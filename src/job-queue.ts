// Zero-dependency memory-aware asynchronous job queue for Rubicon 3D, animation, photo, and offload workloads.
// Paces heavy local jobs against live OS memory availability (with swapless-Linux protection) and per-lane
// concurrency caps so multiple AI agents can queue jobs freely without freezing or OOM-crashing any machine.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type JobLane = 'local_light' | 'local_heavy' | 'offload';
export type JobPriority = 'high' | 'normal' | 'low';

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

export interface JobQueueLimits {
  /** Minimum live available RAM (MB) that must remain free after accounting for a starting local job. */
  reserveMb: number;
  /** Max simultaneous heavy local jobs (3D renders, animations, Chromium snapshots, photo batches). */
  maxLocalHeavy: number;
  /** Max simultaneous light local jobs (Bob solid builds/checks, single photo edits). */
  maxLocalLight: number;
  /** Max simultaneous remote offload jobs dispatched to any single remote peer/device. */
  maxOffloadPerDevice: number;
  /** Max total jobs running concurrently across all lanes. */
  maxTotalConcurrent: number;
  /** Maximum number of queued jobs accepted before backpressure rejection. */
  maxQueued: number;
  /** Bounded number of finished jobs retained in memory (prevents unbounded history RAM growth). */
  maxHistory: number;
  /** Interval (ms) to re-sample system memory while jobs are waiting on memory pressure. */
  pollMs: number;
  /** Max time (ms) a job may wait in memory-pressure hold before failing cleanly instead of hanging forever. */
  memoryWaitTimeoutMs: number;
  /** Default per-job execution timeout (ms). */
  defaultTimeoutMs: number;
}

export interface JobRecord<T = unknown> {
  id: string;
  label: string;
  kind: string;
  lane: JobLane;
  device?: string;
  priority: JobPriority;
  status: JobStatus;
  estimatedMemMb: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  waitReason?: string;
  progress?: string;
  error?: string;
  result?: T;
  meta?: Record<string, unknown>;
}

export interface JobQueueStatus {
  memory: SystemMemorySnapshot;
  limits: JobQueueLimits;
  active: {
    total: number;
    localLight: number;
    localHeavy: number;
    offload: number;
    byDevice: Record<string, number>;
    committedLocalMb: number;
  };
  queued: number;
  underMemoryPressure: boolean;
  jobs: JobRecord[];
}

export interface SubmitJobOptions {
  kind: string;
  label?: string;
  lane?: JobLane;
  device?: string;
  priority?: JobPriority;
  estimatedMemMb?: number;
  timeoutMs?: number;
  meta?: Record<string, unknown>;
}

export interface JobRunnerContext {
  setProgress: (note: string) => void;
  updateMeta: (patch: Record<string, unknown>) => void;
}

export interface JobQueueOptions {
  limits?: Partial<JobQueueLimits>;
  memorySampler?: () => SystemMemorySnapshot;
  onActivity?: () => void;
  onChange?: () => void;
  stateFile?: string;
}

const PRIORITY_RANK: Record<JobPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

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
    // Windows & macOS maintain dynamic pagefiles/swap automatically.
    hasSwap: process.platform !== 'linux',
    cpus,
    source: 'os',
  };
}

/**
 * Compute conservative default concurrency & memory-reserve limits tailored to this machine's RAM and swap.
 * Swapless Linux boxes (e.g. 16 GB with no swap) default to a 20% RAM reserve and max 1 heavy local job.
 */
export function computeDefaultLimits(mem: SystemMemorySnapshot = sampleSystemMemory()): JobQueueLimits {
  const defaultReserveMb = mem.hasSwap
    ? Math.max(1536, Math.round(mem.totalMb * 0.12))
    : Math.max(2048, Math.round(mem.totalMb * 0.20));
  const defaultMaxHeavy = !mem.hasSwap || mem.totalMb <= 20_480 ? 1 : 2;
  const defaultMaxLight = Math.max(2, Math.min(4, Math.floor(mem.cpus / 2) || 2));
  const defaultMaxOffload = 2;

  const maxLocalHeavy = envInt('RUBICON_QUEUE_MAX_HEAVY') ?? defaultMaxHeavy;
  const maxLocalLight = envInt('RUBICON_QUEUE_MAX_LIGHT') ?? defaultMaxLight;
  const maxOffloadPerDevice = envInt('RUBICON_QUEUE_MAX_OFFLOAD') ?? defaultMaxOffload;

  return {
    reserveMb: envInt('RUBICON_QUEUE_RESERVE_MB') ?? defaultReserveMb,
    maxLocalHeavy,
    maxLocalLight,
    maxOffloadPerDevice,
    maxTotalConcurrent: envInt('RUBICON_QUEUE_MAX_TOTAL') ?? (maxLocalHeavy + maxLocalLight + maxOffloadPerDevice * 2),
    maxQueued: envInt('RUBICON_QUEUE_MAX_QUEUED') ?? 200,
    maxHistory: envInt('RUBICON_QUEUE_MAX_HISTORY') ?? 100,
    pollMs: envInt('RUBICON_QUEUE_POLL_MS') ?? 1500,
    memoryWaitTimeoutMs: envInt('RUBICON_QUEUE_MEM_WAIT_MS') ?? 15 * 60_000,
    defaultTimeoutMs: envInt('RUBICON_QUEUE_TIMEOUT_MS') ?? 10 * 60_000,
  };
}

/**
 * Estimate lane, peak local RAM footprint (MB), remote device (if offloaded), and safe timeout
 * for a Rubicon 3D, animation, photo, or offload workload.
 */
export function estimateWorkloadProfile(
  kind: string,
  args: Record<string, unknown> = {},
  defaultOffloadDevice?: string,
): { lane: JobLane; estimatedMemMb: number; device?: string; timeoutMs: number } {
  const width = typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : 800;
  const height = typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : 600;
  const spp = typeof args.spp === 'number' && Number.isFinite(args.spp) ? args.spp : 24;
  const frames = typeof args.frames === 'number' && Number.isFinite(args.frames) ? Math.max(1, Math.round(args.frames)) : 1;
  const pixels = width * height;
  const offloadDevice = (typeof args.offload_device === 'string' && args.offload_device.trim() ? args.offload_device.trim() : '')
    || (typeof args.device === 'string' && args.device.trim() ? args.device.trim() : '')
    || defaultOffloadDevice
    || undefined;
  const execution = args.execution === 'local' || args.execution === 'offload' ? args.execution : 'auto';

  if (kind === 'compute_offload_3d' || kind === 'compute_run' || kind === 'offload') {
    return {
      lane: 'offload',
      estimatedMemMb: 64,
      device: offloadDevice || 'default',
      timeoutMs: 15 * 60_000,
    };
  }

  if (kind === 'studio3d_build_parts') {
    // Uses several processor threads and watches the free memory itself; never beside another heavy job.
    return { lane: 'local_heavy', estimatedMemMb: 1024, timeoutMs: 30 * 60_000 };
  }

  if (kind === 'studio3d_pipe' || kind === 'studio3d_render') {
    const wantsRender = kind === 'studio3d_render'
      || Boolean(args.render_path)
      || Boolean(args.preview);
    const engine = kind === 'studio3d_render' && args.engine === 'three' ? 'three' : 'bob';
    const isHeavyRender = wantsRender && engine === 'bob' && (pixels > 1024 * 768 || spp > 32 || frames > 1);
    const willOffload = Boolean(offloadDevice) && engine === 'bob' && (
      execution === 'offload' || (execution === 'auto' && isHeavyRender)
    );
    if (willOffload) {
      return {
        lane: 'offload',
        estimatedMemMb: 64,
        device: offloadDevice,
        timeoutMs: frames > 1 ? 20 * 60_000 : 12 * 60_000,
      };
    }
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
    const isBlend = p.endsWith('.blend')
      || (Array.isArray(args.models) && args.models.some((m: any) => typeof m?.path === 'string' && m.path.toLowerCase().endsWith('.blend')));
    return {
      lane: 'local_heavy',
      estimatedMemMb: kind === 'compare_3d_models' ? (isBlend ? 1536 : 1024) : (isBlend ? 1280 : 768),
      timeoutMs: isBlend ? 5 * 60_000 : 180_000,
    };
  }

  if (kind === 'photo_batch') {
    const count = Array.isArray(args.files) ? args.files.length : 1;
    return {
      lane: count > 5 ? 'local_heavy' : 'local_light',
      estimatedMemMb: count > 5 ? 512 : 256,
      timeoutMs: 5 * 60_000,
    };
  }

  if (kind === 'photo_edit' || kind === 'photo_compare') {
    return { lane: 'local_light', estimatedMemMb: 256, timeoutMs: 60_000 };
  }

  // Conservative default for unknown job kinds
  return { lane: 'local_heavy', estimatedMemMb: 768, timeoutMs: 5 * 60_000 };
}

interface InternalJob<T = unknown> {
  record: JobRecord<T>;
  seq: number;
  enqueuedMs: number;
  timeoutMs: number;
  runner: (signal: AbortSignal, ctx: JobRunnerContext) => Promise<T>;
  abortController: AbortController | null;
  donePromise: Promise<JobRecord<T>>;
  resolveDone: (rec: JobRecord<T>) => void;
}

export class JobQueue {
  private readonly limits: JobQueueLimits;
  private readonly memorySampler: () => SystemMemorySnapshot;
  private readonly onActivity?: () => void;
  private readonly onChange?: () => void;
  private readonly stateFile?: string;
  private readonly entries = new Map<string, InternalJob<any>>();
  private readonly pendingIds: string[] = [];
  private readonly runningIds = new Set<string>();
  private readonly historyIds: string[] = [];
  private nextSeq = 1;
  private pollTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(opts: JobQueueOptions = {}) {
    this.memorySampler = opts.memorySampler ?? sampleSystemMemory;
    const defaults = computeDefaultLimits(this.memorySampler());
    this.limits = { ...defaults, ...opts.limits };
    this.onActivity = opts.onActivity;
    this.onChange = opts.onChange;
    this.stateFile = opts.stateFile;
  }

  getLimits(): JobQueueLimits {
    return { ...this.limits };
  }

  private cloneRecord<T>(rec: JobRecord<T>): JobRecord<T> {
    return { ...rec, ...(rec.meta ? { meta: { ...rec.meta } } : {}) };
  }

  private activeCounts(): JobQueueStatus['active'] {
    let localLight = 0;
    let localHeavy = 0;
    let offload = 0;
    let committedLocalMb = 0;
    const byDevice: Record<string, number> = {};
    for (const id of this.runningIds) {
      const entry = this.entries.get(id);
      if (!entry) continue;
      const r = entry.record;
      if (r.lane === 'local_light') {
        localLight++;
        committedLocalMb += r.estimatedMemMb;
      } else if (r.lane === 'local_heavy') {
        localHeavy++;
        committedLocalMb += r.estimatedMemMb;
      } else {
        offload++;
        const dev = r.device || 'default';
        byDevice[dev] = (byDevice[dev] ?? 0) + 1;
      }
    }
    return {
      total: this.runningIds.size,
      localLight,
      localHeavy,
      offload,
      byDevice,
      committedLocalMb,
    };
  }

  /** Submit a job to the queue; returns immediately with the queued JobRecord while execution is scheduled asynchronously. */
  submit<T>(
    opts: SubmitJobOptions,
    runner: (signal: AbortSignal, ctx: JobRunnerContext) => Promise<T>,
  ): JobRecord<T> {
    if (this.closed) {
      throw new Error('Job queue is closed.');
    }
    if (this.pendingIds.length >= this.limits.maxQueued) {
      throw new Error(`Job queue is full (${this.pendingIds.length}/${this.limits.maxQueued} queued). Wait for active jobs or cancel unused ones.`);
    }

    const id = `qjob_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const priority: JobPriority = opts.priority === 'high' || opts.priority === 'low' ? opts.priority : 'normal';
    const lane: JobLane = opts.lane ?? 'local_heavy';
    const estimatedMemMb = Math.max(
      32,
      Math.round(opts.estimatedMemMb ?? (lane === 'offload' ? 64 : lane === 'local_light' ? 256 : 768)),
    );
    const timeoutMs = Math.max(1000, Math.round(opts.timeoutMs ?? this.limits.defaultTimeoutMs));

    const record: JobRecord<T> = {
      id,
      label: opts.label?.trim() || opts.kind,
      kind: opts.kind,
      lane,
      ...(opts.device ? { device: opts.device } : {}),
      priority,
      status: 'queued',
      estimatedMemMb,
      createdAt: new Date().toISOString(),
      ...(opts.meta ? { meta: { ...opts.meta } } : {}),
    };

    let resolveDone!: (rec: JobRecord<T>) => void;
    const donePromise = new Promise<JobRecord<T>>((resolve) => {
      resolveDone = resolve;
    });

    const internal: InternalJob<T> = {
      record,
      seq: this.nextSeq++,
      enqueuedMs: Date.now(),
      timeoutMs,
      runner,
      abortController: null,
      donePromise,
      resolveDone,
    };

    this.entries.set(id, internal);
    this.pendingIds.push(id);
    this.sortPending();
    this.persistSnapshot();
    this.onActivity?.();
    this.onChange?.();

    queueMicrotask(() => this.pump());
    return this.cloneRecord(record);
  }

  private sortPending() {
    this.pendingIds.sort((aId, bId) => {
      const a = this.entries.get(aId);
      const b = this.entries.get(bId);
      if (!a || !b) return 0;
      const pa = PRIORITY_RANK[a.record.priority];
      const pb = PRIORITY_RANK[b.record.priority];
      if (pa !== pb) return pa - pb;
      return a.seq - b.seq;
    });
  }

  private armPollTimer() {
    if (this.closed || this.pollTimer || this.pendingIds.length === 0) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.pump();
    }, this.limits.pollMs);
    this.pollTimer.unref();
  }

  private clearPollTimer() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Re-evaluate queued jobs against current memory and lane concurrency limits and launch all eligible jobs. */
  pump() {
    if (this.closed || this.pendingIds.length === 0) {
      this.clearPollTimer();
      return;
    }

    const mem = this.memorySampler();
    const active = this.activeCounts();
    const maxLocalBudgetMb = Math.max(512, mem.totalMb - this.limits.reserveMb);
    const now = Date.now();
    const toStart: InternalJob<any>[] = [];
    const toExpire: InternalJob<any>[] = [];
    let waitChanged = false;
    const setWait = (rec: JobRecord, reason: string | undefined) => {
      if (rec.waitReason !== reason) {
        rec.waitReason = reason;
        waitChanged = true;
      }
    };

    for (const id of this.pendingIds) {
      const entry = this.entries.get(id);
      if (!entry || entry.record.status !== 'queued') continue;
      const r = entry.record;

      if (active.total >= this.limits.maxTotalConcurrent) {
        setWait(r, `waiting for global concurrency slot (${active.total}/${this.limits.maxTotalConcurrent} active)`);
        continue;
      }

      if (r.lane === 'offload') {
        const dev = r.device || 'default';
        const devActive = active.byDevice[dev] ?? 0;
        if (devActive >= this.limits.maxOffloadPerDevice) {
          setWait(r, `waiting for offload slot on ${dev} (${devActive}/${this.limits.maxOffloadPerDevice} active)`);
          continue;
        }
        active.total++;
        active.offload++;
        active.byDevice[dev] = devActive + 1;
        setWait(r, undefined);
        toStart.push(entry);
        continue;
      }

      // Local lane concurrency check
      if (r.lane === 'local_heavy' && active.localHeavy >= this.limits.maxLocalHeavy) {
        setWait(r, `waiting for local heavy slot (${active.localHeavy}/${this.limits.maxLocalHeavy} active)`);
        continue;
      }
      if (r.lane === 'local_light' && active.localLight >= this.limits.maxLocalLight) {
        setWait(r, `waiting for local light slot (${active.localLight}/${this.limits.maxLocalLight} active)`);
        continue;
      }

      // Memory-awareness check (two guards: live available RAM + peak committed local budget)
      const projectedFreeMb = mem.availableMb - r.estimatedMemMb;
      const projectedCommittedMb = active.committedLocalMb + r.estimatedMemMb;
      const fitsLive = projectedFreeMb >= this.limits.reserveMb;
      const fitsBudget = projectedCommittedMb <= maxLocalBudgetMb;

      if (!fitsLive || !fitsBudget) {
        const waitedMs = now - entry.enqueuedMs;
        if (waitedMs >= this.limits.memoryWaitTimeoutMs) {
          toExpire.push(entry);
          continue;
        }
        setWait(r, !fitsLive
          ? `waiting for memory: need ${r.estimatedMemMb} MB + ${this.limits.reserveMb} MB reserve, only ${mem.availableMb} MB available`
          : `waiting for memory budget: committed ${active.committedLocalMb} MB + ${r.estimatedMemMb} MB exceeds ${maxLocalBudgetMb} MB cap`);
        continue;
      }

      active.total++;
      if (r.lane === 'local_heavy') active.localHeavy++;
      else active.localLight++;
      active.committedLocalMb += r.estimatedMemMb;
      setWait(r, undefined);
      toStart.push(entry);
    }

    for (const entry of toExpire) {
      this.removePending(entry.record.id);
      entry.record.status = 'failed';
      entry.record.finishedAt = new Date().toISOString();
      entry.record.error = `Timed out waiting for sufficient system memory (${mem.availableMb} MB available, reserve ${this.limits.reserveMb} MB, need ${entry.record.estimatedMemMb} MB).`;
      this.recordFinished(entry);
    }

    for (const entry of toStart) {
      this.removePending(entry.record.id);
      this.startEntry(entry);
    }

    if (this.pendingIds.length > 0) {
      this.armPollTimer();
    } else {
      this.clearPollTimer();
    }
    if (toExpire.length || toStart.length || waitChanged) {
      this.persistSnapshot();
      if (toExpire.length || waitChanged) this.onChange?.();
    }
  }

  private removePending(id: string) {
    const idx = this.pendingIds.indexOf(id);
    if (idx >= 0) this.pendingIds.splice(idx, 1);
  }

  private startEntry(entry: InternalJob<any>) {
    const r = entry.record;
    r.status = 'running';
    r.startedAt = new Date().toISOString();
    r.waitReason = undefined;
    const ac = new AbortController();
    entry.abortController = ac;
    this.runningIds.add(r.id);
    this.onActivity?.();
    this.onChange?.();

    const t0 = performance.now();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`Job timed out after ${entry.timeoutMs} ms.`));
    }, entry.timeoutMs);
    timer.unref();

    const ctx: JobRunnerContext = {
      setProgress: (note: string) => {
        if (r.status === 'running') {
          r.progress = note;
          this.onChange?.();
        }
      },
      updateMeta: (patch: Record<string, unknown>) => {
        if (r.status === 'running' || r.status === 'done') {
          r.meta = { ...(r.meta ?? {}), ...patch };
          this.onChange?.();
        }
      },
    };

    Promise.resolve()
      .then(() => entry.runner(ac.signal, ctx))
      .then((result) => {
        if (r.status === 'running') {
          r.status = 'done';
          r.result = result;
        }
      })
      .catch((err) => {
        if (r.status === 'running') {
          if (ac.signal.aborted && !timedOut) {
            r.status = 'cancelled';
            r.error = 'Job was cancelled.';
          } else {
            r.status = 'failed';
            r.error = timedOut
              ? `Job timed out after ${entry.timeoutMs} ms.`
              : (err instanceof Error ? err.message : String(err));
          }
        }
      })
      .finally(() => {
        clearTimeout(timer);
        entry.abortController = null;
        this.runningIds.delete(r.id);
        r.finishedAt = r.finishedAt ?? new Date().toISOString();
        r.elapsedMs = Number((performance.now() - t0).toFixed(1));
        this.recordFinished(entry);
        this.onActivity?.();
        this.persistSnapshot();
        this.onChange?.();
        queueMicrotask(() => this.pump());
      });
  }

  private recordFinished(entry: InternalJob<any>) {
    this.historyIds.push(entry.record.id);
    while (this.historyIds.length > this.limits.maxHistory) {
      const oldest = this.historyIds.shift();
      if (oldest && !this.runningIds.has(oldest) && !this.pendingIds.includes(oldest)) {
        this.entries.delete(oldest);
      }
    }
    entry.resolveDone(this.cloneRecord(entry.record));
  }

  get(id: string): JobRecord | null {
    const entry = this.entries.get(id);
    return entry ? this.cloneRecord(entry.record) : null;
  }

  list(filter?: { status?: JobStatus; limit?: number }): JobRecord[] {
    let items = [...this.entries.values()].map((e) => this.cloneRecord(e.record));
    if (filter?.status) items = items.filter((j) => j.status === filter.status);
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (filter?.limit && filter.limit > 0) items = items.slice(0, filter.limit);
    return items;
  }

  status(filter?: { status?: JobStatus; limit?: number }): JobQueueStatus {
    const memory = this.memorySampler();
    const active = this.activeCounts();
    return {
      memory,
      limits: { ...this.limits },
      active,
      queued: this.pendingIds.length,
      underMemoryPressure: memory.availableMb < this.limits.reserveMb,
      jobs: this.list(filter),
    };
  }

  /** Wait for one or more jobs to settle (mode 'all' or 'any') up to timeoutMs without cancelling them on timeout. */
  async wait(
    ids: string | string[],
    opts: { mode?: 'all' | 'any'; timeoutMs?: number } = {},
  ): Promise<{ completed: boolean; timedOut: boolean; jobs: JobRecord[] }> {
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!list.length) return { completed: true, timedOut: false, jobs: [] };

    const entries: InternalJob<any>[] = [];
    for (const id of list) {
      const entry = this.entries.get(id);
      if (!entry) throw new Error(`Job not found: ${id}`);
      entries.push(entry);
    }

    const mode = opts.mode === 'any' ? 'any' : 'all';
    const isSettled = (r: JobRecord) => r.status === 'done' || r.status === 'failed' || r.status === 'cancelled';
    const alreadyDone = mode === 'any'
      ? entries.some((e) => isSettled(e.record))
      : entries.every((e) => isSettled(e.record));
    if (alreadyDone) {
      return { completed: true, timedOut: false, jobs: entries.map((e) => this.cloneRecord(e.record)) };
    }

    const timeoutMs = Math.max(50, Math.min(120_000, Math.round(opts.timeoutMs ?? 30_000)));
    const targetPromise = mode === 'any'
      ? Promise.race(entries.map((e) => e.donePromise)).then(() => 'done' as const)
      : Promise.all(entries.map((e) => e.donePromise)).then(() => 'done' as const);

    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref();
    });

    const winner = await Promise.race([targetPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    return {
      completed: winner === 'done',
      timedOut: winner === 'timeout',
      jobs: entries.map((e) => this.cloneRecord(e.record)),
    };
  }

  /** Wait until a single job settles (governed by the job's own timeoutMs and cancellation). */
  async awaitDone<T = unknown>(id: string): Promise<JobRecord<T>> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Job not found: ${id}`);
    const settled = await entry.donePromise;
    return this.cloneRecord(settled as JobRecord<T>);
  }

  /** Cancel a queued or running job. Returns true if it was active/queued and cancelled. */
  cancel(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    const r = entry.record;
    if (r.status === 'queued') {
      this.removePending(id);
      r.status = 'cancelled';
      r.waitReason = undefined;
      r.finishedAt = new Date().toISOString();
      this.recordFinished(entry);
      this.persistSnapshot();
      this.onChange?.();
      return true;
    }
    if (r.status === 'running') {
      r.status = 'cancelled';
      r.finishedAt = new Date().toISOString();
      r.error = 'Job was cancelled.';
      try { entry.abortController?.abort(new Error('Job was cancelled.')); } catch {}
      this.persistSnapshot();
      this.onChange?.();
      return true;
    }
    return false;
  }

  /** Shut down the queue cleanly, cancelling pending/running jobs and clearing timers. */
  close() {
    this.closed = true;
    this.clearPollTimer();
    for (const id of [...this.pendingIds]) this.cancel(id);
    for (const id of [...this.runningIds]) this.cancel(id);
  }

  private persistSnapshot() {
    if (!this.stateFile) return;
    try {
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const snap = {
        updatedAt: new Date().toISOString(),
        limits: this.limits,
        jobs: this.list({ limit: 50 }).map((j) => ({
          id: j.id,
          label: j.label,
          kind: j.kind,
          lane: j.lane,
          device: j.device,
          priority: j.priority,
          status: j.status,
          estimatedMemMb: j.estimatedMemMb,
          createdAt: j.createdAt,
          startedAt: j.startedAt,
          finishedAt: j.finishedAt,
          elapsedMs: j.elapsedMs,
          waitReason: j.waitReason,
          progress: j.progress,
          error: j.error,
        })),
      };
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snap, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch {
      // Snapshot persistence is best-effort and must never disrupt active jobs.
    }
  }
}
