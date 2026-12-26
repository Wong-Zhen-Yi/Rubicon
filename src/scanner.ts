import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  primaryVideoStream,
  type CatalogStore,
  type ExternalSubtitle,
  type LibraryFileEntry,
  type LibraryInfo,
  type RootScanRecord,
  type RootScanState,
} from './catalog.ts';
import { now, type LibraryType } from './db.ts';
import type { FFmpeg, ProbeResult } from './ffmpeg.ts';
import type { Locks } from './lock.ts';
import { looksLikeModel, MODEL_EXTENSIONS, modelFormat } from './model-meta.ts';
import { displaySize, PHOTO_EXTENSIONS, photoFormat, readPhotoMeta } from './photo-meta.ts';
import {
  IMAGE_EXTENSIONS, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS,
  parseEpisodeName, parseMovieName, parseSeasonFolder, parseTitleAndYear, sortTitle, stripExt, subtitleLanguage, cleanTitle,
} from './parse.ts';

const SKIP_DIRS = new Set(['@eadir', '$recycle.bin', 'system volume information', 'lost+found', '.trash', '#recycle', 'sample', 'samples']);
/** Photos and 3D model libraries keep sample folders: only NAS thumbnail and recycle folders are skipped. */
const PHOTO_SKIP_DIRS = new Set(['@eadir', '$recycle.bin', 'system volume information', 'lost+found', '.trash', '#recycle']);
/** A whole-computer search skips pictures smaller than this on their short side: icons, sprites, emoji. */
export const MIN_COMPUTER_PHOTO_SIDE = 256;
/** Automatic scans of a whole-computer library are at least this far apart. A manual scan runs any time. */
export const COMPUTER_RESCAN_SECONDS = 24 * 60 * 60;
/** Number of file DB writes batched into a single SQLite transaction. */
const DB_BATCH_SIZE = 150;
/** Bounded filesystem I/O concurrency during video directory walks. */
const WALK_IO_CONCURRENCY = 8;

export type ScannerLocks = Pick<Locks, 'isLocked' | 'unscoped'>;

export interface IdleScanOptions {
  /** Whether automatic scans should wait until the PC is idle. */
  enabled: () => boolean;
  /** Whether the PC is currently idle, and if not, optionally how long to wait before the next poll. */
  check: () => Promise<boolean | { idle: boolean; retryMs?: number }>;
  /** Milliseconds between PC idle polls while automatic scans are waiting. Defaults to `retryMs`, or else 15_000. */
  pollMs?: number;
  /** Milliseconds between mid-scan busy checks during an automatic scan. Defaults to 10_000. */
  yieldCheckMs?: number;
}

/** Options for photos and 3D model libraries. Tests pass their own roots so a test never walks the real disk. */
export interface PhotoScanOptions {
  /** The places a whole-computer library searches. */
  computerRoots?: () => Promise<string[]>;
  /** Made once per scan: whether a whole-computer search enters folder `name` inside `dir`. */
  computerFolders?: () => (dir: string, name: string) => boolean;
  /** Milliseconds of work before a rest, and the rest, for photo and model scans. */
  pace?: { workMs: number; restMs: number };
  /** Milliseconds a scan's loops may hold up other requests. Tests pass 0 to let them in at every step. */
  turnMs?: number;
  /** Optional PC idle monitor: when enabled, automatic scans only run while the PC is idle. */
  idle?: IdleScanOptions;
}

/** Keeps a photo or model scan light: after each short burst of work it rests, so it never takes over the processor or disk. */
class Pacer {
  private start = performance.now();
  private workMs: number;
  private restMs: number;
  constructor(pace: { workMs: number; restMs: number }) {
    this.workMs = pace.workMs;
    this.restMs = pace.restMs;
  }

  async step() {
    if (performance.now() - this.start < this.workMs) return;
    await new Promise((r) => setTimeout(r, this.restMs));
    this.start = performance.now();
  }
}

/** Lets waiting requests run between steps of a long loop. Unlike Pacer it doesn't rest: the loop goes on right after them. */
class Turns {
  private start = performance.now();
  private workMs: number;
  constructor(workMs: number) {
    this.workMs = workMs;
  }

  get due() { return performance.now() - this.start >= this.workMs; }

  async next() {
    await nextTurn();
    this.start = performance.now();
  }
}

/** Simple semaphore bounding concurrent filesystem calls without deadlocking recursive directory walks. */
class Concurrency {
  private active = 0;
  private waiting: (() => void)[] = [];
  private max: number;
  constructor(max: number) {
    this.max = max;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

export interface ScanStatus {
  running: boolean;
  /** True when automatic scans are queued or paused waiting for the PC to become idle. */
  waitingForIdle?: boolean;
  libraryId: number | null;
  libraryName: string | null;
  found: number;
  processed: number;
  added: number;
  removed: number;
  errors: string[];
  roots: RootScanRecord[];
  startedAt: number | null;
  finishedAt: number | null;
}

interface FoundFile {
  root: string;
  file: string;
  size: number;
  mtime: number;
  subtitles: ExternalSubtitle[];
  images: Map<string, string>;
  seriesPoster: string | null;
}

type SeriesCache = Map<string, { id: number; poster: string | null }>;

export class Scanner {
  status: ScanStatus = blankStatus();
  private queue: number[] = [];
  /** Automatic scans deferred until the PC is idle. */
  private idleQueue: number[] = [];
  private confirmEmpty = new Set<number>();
  private catalog: CatalogStore;
  private ff: Pick<FFmpeg, 'probe'>;
  private organizeShows: () => boolean;
  private checkingRoots = false;
  private stopped = false;
  private gate?: Promise<void>;
  private resume?: () => void;
  private idleGate?: Promise<void>;
  private resumeIdle?: () => void;
  private idleTimer?: NodeJS.Timeout;
  private checkingIdle = false;
  private currentAutomatic = false;
  private lastIdleCheck = 0;
  private preemptedByActivity = false;
  private photoOptions: PhotoScanOptions;
  private locks?: ScannerLocks;

  get paused() { return !!this.gate; }

  setPaused(paused: boolean) {
    if (paused && !this.gate) this.gate = new Promise((resolve) => { this.resume = resolve; });
    if (!paused) {
      this.resume?.();
      this.gate = this.resume = undefined;
      if (this.idleQueue.length && !this.status.running) this.scheduleIdleCheck(0);
    }
  }
  /** Called each time the queue empties, so new titles can be translated. */
  onIdle: (() => void) | null = null;

  constructor(
    catalog: CatalogStore,
    ff: Pick<FFmpeg, 'probe'>,
    organizeShows = () => false,
    photoOptions: PhotoScanOptions = {},
    locks?: ScannerLocks,
  ) {
    this.catalog = catalog;
    this.ff = ff;
    this.organizeShows = organizeShows;
    this.photoOptions = photoOptions;
    this.locks = locks;
  }

  private idleOnly(): boolean {
    return Boolean(this.photoOptions.idle?.enabled());
  }

  private async checkIdle(ifFailed: boolean): Promise<{ idle: boolean; retryMs?: number }> {
    const answer = await this.photoOptions.idle!.check().catch(() => ifFailed);
    return typeof answer === 'boolean' ? { idle: answer } : answer;
  }

  private wakeIdleGate() {
    this.resumeIdle?.();
    this.idleGate = this.resumeIdle = undefined;
  }

  private clearIdleTimer() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdleCheck(delayMs = this.photoOptions.idle?.pollMs ?? 15_000) {
    if (this.stopped || this.checkingIdle || !this.photoOptions.idle) return;
    if (!this.idleQueue.length && !this.idleGate) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.pollIdle();
    }, delayMs).unref();
  }

  private async pollIdle() {
    if (this.stopped || this.checkingIdle) return;
    const idleOpts = this.photoOptions.idle;
    if (!idleOpts) return;
    if (!this.idleQueue.length && !this.idleGate) {
      this.status.waitingForIdle = false;
      return;
    }
    if (this.gate) {
      this.scheduleIdleCheck();
      return;
    }
    this.checkingIdle = true;
    let retryMs: number | undefined;
    try {
      const pc = idleOpts.enabled() ? await this.checkIdle(false) : { idle: true, retryMs: undefined };
      retryMs = pc.retryMs;
      if (this.stopped) return;
      if (!pc.idle) {
        this.status.waitingForIdle = Boolean(this.idleQueue.length || this.idleGate);
        return;
      }
      this.lastIdleCheck = Date.now();
      this.status.waitingForIdle = false;
      if (this.idleGate) {
        this.wakeIdleGate();
      } else if (!this.status.running && this.idleQueue.length) {
        this.startDrain();
      }
    } finally {
      this.checkingIdle = false;
      if (!this.stopped && !this.idleTimer && (this.idleGate || (!this.status.running && this.idleQueue.length))) {
        this.scheduleIdleCheck(idleOpts.pollMs ?? retryMs);
      }
    }
  }

  /** Re-evaluate waiting automatic scans after scanOnlyWhenIdle / scanIdleMinutes settings change. */
  onIdlePolicyChange() {
    if (this.stopped) return;
    if (!this.idleOnly()) {
      this.clearIdleTimer();
      this.status.waitingForIdle = false;
      if (this.idleGate) this.wakeIdleGate();
      if (this.idleQueue.length) {
        for (const id of this.idleQueue.splice(0)) {
          if (!this.queue.includes(id) && this.status.libraryId !== id) this.queue.push(id);
        }
        if (!this.status.running && this.queue.length) this.startDrain();
      }
      return;
    }
    if (this.idleQueue.length || this.idleGate) this.scheduleIdleCheck(0);
  }

  private startDrain() {
    const start = () => { void this.drain(); };
    if (this.locks) this.locks.unscoped(start);
    else start();
  }

  /** Queue libraries for scanning; returns immediately. Automatic scans wait for PC idle when configured. */
  enqueue(libraryIds: number[], opts: { confirmEmpty?: boolean; automatic?: boolean } = {}) {
    if (this.stopped) return;
    if (opts.automatic && this.idleOnly()) {
      let added = false;
      for (const id of libraryIds) {
        if (opts.confirmEmpty) this.confirmEmpty.add(id);
        if (!this.queue.includes(id) && !this.idleQueue.includes(id) && this.status.libraryId !== id) {
          this.idleQueue.push(id);
          added = true;
        }
      }
      if (added || this.idleQueue.length) {
        if (!this.status.running) this.status.waitingForIdle = true;
        this.scheduleIdleCheck(0);
      }
      return;
    }
    for (const id of libraryIds) {
      if (opts.confirmEmpty) this.confirmEmpty.add(id);
      const idleIdx = this.idleQueue.indexOf(id);
      if (idleIdx >= 0) this.idleQueue.splice(idleIdx, 1);
      if (!this.queue.includes(id) && this.status.libraryId !== id) this.queue.push(id);
    }
    if (this.queue.length && this.idleGate) {
      // A manual scan was requested while an automatic scan was paused for idle: let the manual scan proceed.
      this.currentAutomatic = false;
      this.status.waitingForIdle = false;
      this.wakeIdleGate();
    }
    // An empty queue (startup or Scan all with no libraries) must not invent a finished scan.
    if (!this.status.running && this.queue.length) {
      this.startDrain();
    }
  }

  /**
   * `automatic`: a scan nobody asked for (at startup or on the timer). Those leave out whole-computer libraries
   * scanned in the last day, because walking every drive each hour would not be light.
   */
  enqueueAll(opts: { automatic?: boolean } = {}) {
    const collect = () => this.catalog.listLibraryIds().filter((id) => {
      if (!opts.automatic) return true;
      const lib = this.catalog.getLibrary(id);
      return !lib?.wholeComputer || !lib.lastScanAt || now() - lib.lastScanAt >= COMPUTER_RESCAN_SECONDS;
    });
    const ids = this.locks ? this.locks.unscoped(collect) : collect();
    if (opts.automatic) this.enqueue(ids, { automatic: true });
    else this.enqueue(ids);
  }

  /** Whether any tracked library root is currently offline or awaiting confirmation. */
  hasOfflineRoots(): boolean {
    const check = () => (this.catalog.listRootScans?.() ?? []).some(
      (r) => r.state === 'offline' || r.state === 'confirmationRequired',
    );
    return this.locks ? this.locks.unscoped(check) : check();
  }

  /** Check for connection changes separately from full scans. */
  async checkConnections() {
    if (this.checkingRoots || this.status.running || this.stopped) return;
    this.checkingRoots = true;
    try {
      for (const record of this.catalog.listRootScans?.() ?? []) {
        const { libraryId, root, state } = record;
        if (!this.catalog.getLibrary(libraryId)?.paths.includes(root)) continue;
        const mount = this.catalog.rootMounts?.(libraryId).get(root);
        const online = await readRoot(root, mount).then(() => true, () => false);
        if (online === (state === 'offline')) this.enqueue([libraryId]);
        else if (online && state === 'confirmationRequired' && await hasEntries(root)) this.enqueue([libraryId]);
        if (this.status.running || this.stopped) return;
      }
    } finally {
      this.checkingRoots = false;
    }
  }

  async stop() {
    this.stopped = true;
    this.clearIdleTimer();
    this.setPaused(false);
    this.queue.length = 0;
    this.idleQueue.length = 0;
    this.status.waitingForIdle = false;
    this.wakeIdleGate();
    await this.idle();
  }

  /** Resolves when the queue is empty. Mostly for tests. */
  async idle() {
    while (this.status.running) await new Promise((r) => setTimeout(r, 50));
  }

  /**
   * Called immediately when Rubicon starts being used (API/CLI/agent request, playback, 3D rendering).
   * Preempts any running automatic scan at the next file/folder boundary without waiting for the poll interval.
   */
  notifyActivity() {
    if (this.stopped || !this.currentAutomatic || !this.idleOnly()) return;
    this.preemptedByActivity = true;
    this.lastIdleCheck = 0;
  }

  /** Pause an automatic scan mid-flight if the user returns, Rubicon becomes active, or CPU spikes; resume once idle again. */
  private async yieldIfBusy(flush?: () => void) {
    if (this.gate) {
      flush?.();
      while (this.gate) await this.gate;
    }
    if (this.stopped || !this.currentAutomatic || !this.idleOnly()) return;
    if (this.idleGate) {
      flush?.();
      while (this.idleGate && !this.stopped) await this.idleGate;
      return;
    }
    const idleOpts = this.photoOptions.idle!;
    const yieldEvery = idleOpts.yieldCheckMs ?? 10_000;
    const preempted = this.preemptedByActivity;
    if (!preempted && Date.now() - this.lastIdleCheck < yieldEvery) return;
    this.preemptedByActivity = false;
    this.lastIdleCheck = Date.now();
    const stillIdle = preempted ? false : (await this.checkIdle(true)).idle;
    if (stillIdle || this.stopped || !this.currentAutomatic || !this.idleOnly()) return;
    flush?.();
    this.status.waitingForIdle = true;
    if (!this.idleGate) {
      this.idleGate = new Promise((resolve) => { this.resumeIdle = resolve; });
    }
    this.scheduleIdleCheck();
    while (this.idleGate && !this.stopped) await this.idleGate;
    this.status.waitingForIdle = false;
  }

  private drain(): Promise<void> {
    return this.locks ? this.locks.unscoped(() => this.runDrain()) : this.runDrain();
  }

  private async runDrain() {
    this.status = { ...blankStatus(), running: true, startedAt: now() };
    while (this.queue.length || this.idleQueue.length) {
      while (this.gate) await this.gate;
      if (this.stopped) break;
      let id: number;
      if (this.queue.length) {
        this.currentAutomatic = false;
        id = this.queue.shift()!;
      } else {
        if (this.idleOnly()) {
          const idleOpts = this.photoOptions.idle!;
          const yieldEvery = idleOpts.yieldCheckMs ?? 10_000;
          const stale = this.preemptedByActivity || Date.now() - this.lastIdleCheck >= yieldEvery;
          if (stale) {
            this.preemptedByActivity = false;
            const pcIdle = (await this.checkIdle(false)).idle;
            if (!pcIdle && !this.stopped && !this.queue.length && this.idleOnly()) {
              // PC became busy before starting the next queued automatic library: stop draining and wait for idle.
              break;
            }
            this.lastIdleCheck = Date.now();
            if (this.queue.length) continue;
          }
        }
        this.currentAutomatic = true;
        id = this.idleQueue.shift()!;
      }
      const lib = this.catalog.getLibrary(id);
      if (!lib) continue;
      this.status.libraryId = lib.id;
      this.status.libraryName = lib.name;
      try {
        await this.scanLibrary(lib);
      } catch {
        this.status.errors.push('A library scan could not finish.');
      }
    }
    this.currentAutomatic = false;
    this.status.running = false;
    this.status.libraryId = null;
    this.status.libraryName = null;
    this.status.finishedAt = now();
    this.status.waitingForIdle = !this.stopped && this.idleQueue.length > 0 && this.idleOnly();
    if (this.status.waitingForIdle) this.scheduleIdleCheck();
    else if (!this.stopped) this.onIdle?.();
  }

  private inTransaction<T>(fn: () => T): T {
    return this.catalog.transaction ? this.catalog.transaction(fn) : fn();
  }

  private async scanLibrary(lib: LibraryInfo) {
    const photos = lib.type === 'photos';
    const models = lib.type === 'models';
    // Photos and models: folders are albums, and the scan is paced and one file at a time.
    const gallery = photos || models;
    const whole = gallery && lib.wholeComputer;
    if (gallery && !this.catalog.ensureAlbum) return;
    let roots = lib.paths;
    if (whole) {
      if (!this.photoOptions.computerRoots) return;
      roots = await this.photoOptions.computerRoots().catch(() => []);
    }
    const allowEmptyPrune = this.confirmEmpty.delete(lib.id);
    const turns = new Turns(this.photoOptions.turnMs ?? 10);
    const existing = new Map<string, LibraryFileEntry>();
    for (let after: string | undefined = ''; after !== undefined;) {
      const page = this.catalog.filesAfter(photos ? 'photos' : models ? 'models' : 'items', lib.id, after);
      for (const { path: file, ...row } of page) existing.set(file, row);
      after = page.at(-1)?.path;
      if (turns.due) await turns.next();
    }
    const pacer = new Pacer(this.photoOptions.pace ?? { workMs: 15, restMs: 30 });
    const enter = whole ? this.photoOptions.computerFolders?.() ?? (() => true) : undefined;
    const albums = new Map<string, number>();
    const seriesCache: SeriesCache = new Map();
    const walkIo = new Concurrency(WALK_IO_CONCURRENCY);
    const found: FoundFile[] = [];
    const unreadableDirs: string[] = [];
    const seen = new Set<string>();
    const seriesPoster = lib.type === 'shows' ? undefined : null;
    const mounts = this.catalog.rootMounts?.(lib.id) ?? new Map<string, string>();
    const previousRoots = new Map(this.catalog.listRootScans?.(lib.id).map((record) => [record.root, record.state]));
    const rootStats = new Map<string, fs.Stats>();

    const rootMeta = new Map<string, {
      state: RootScanState;
      reason: string | null;
      added: number;
      updated: number;
      removed: number;
      retained: number;
      errors: number;
    }>();
    const existingByRoot = new Map<string, number>();
    for (const root of roots) existingByRoot.set(root, 0);
    const inRoot = roots.map((root) => insideOf(root));
    const ownerOf = (file: string) => roots.find((_, i) => inRoot[i](file));
    for (const file of existing.keys()) {
      if (turns.due) await turns.next();
      const owner = ownerOf(file);
      if (owner) existingByRoot.set(owner, (existingByRoot.get(owner) ?? 0) + 1);
    }

    for (const root of roots) {
      const info = { state: 'online' as RootScanState, reason: null as string | null, added: 0, updated: 0, removed: 0, retained: 0, errors: 0 };
      rootMeta.set(root, info);
      const offline = () => {
        this.status.errors.push('A library drive or folder is disconnected or unreadable.');
        unreadableDirs.push(root);
        info.state = 'offline';
        info.reason = 'Reconnect the drive or restore access to this folder.';
      };
      const before = found.length;
      let entryCount: number;
      const errBefore = this.status.errors.length;
      try {
        const { stat, mount } = await readRoot(root, mounts.get(root));
        rootStats.set(root, stat);
        if (mount) this.catalog.rememberRootMount?.(lib.id, root, mount);
        entryCount = gallery
          ? await walkGallery(root, stat, found, whole ? [] : this.status.errors, unreadableDirs, seen, {
            extensions: models ? MODEL_EXTENSIONS : PHOTO_EXTENSIONS,
            enter,
            pace: () => pacer.step(),
            gate: () => this.yieldIfBusy(),
            stopped: () => this.stopped,
          })
          : await walk(root, root, found, this.status.errors, unreadableDirs, seen, seriesPoster, walkIo, {
            gate: () => this.yieldIfBusy(),
            stopped: () => this.stopped,
          });
        if (this.stopped) return;
        if (entryCount < 0 || !sameFolder(stat, (await readRoot(root, mount)).stat)) throw new Error('Root changed.');
      } catch {
        found.length = before;
        rootStats.delete(root);
        offline();
        continue;
      }
      const walkErrors = this.status.errors.length - errBefore;
      info.errors += walkErrors;
      const indexed = existingByRoot.get(root) ?? 0;
      const previouslyOffline = previousRoots.get(root) === 'offline' || previousRoots.get(root) === 'confirmationRequired';
      if (entryCount === 0 && (indexed >= 2 || indexed === 1 && previouslyOffline) && !allowEmptyPrune) {
        // Protect against an unmounted drive or NAS share presenting as an empty mount directory.
        const count = existingByRoot.get(root) ?? 0;
        const msg = `Root folder is empty; retained ${count} items to protect against an unmounted drive.`;
        this.status.errors.push(msg);
        unreadableDirs.push(root);
        info.state = 'confirmationRequired';
        info.reason = msg;
      } else if (walkErrors > 0) {
        info.state = 'partial';
        info.reason = `${walkErrors} folder or file error(s) during scan.`;
      }
    }
    await this.yieldIfBusy();
    if (!this.checkFolders(lib)) return;
    if (lib.type === 'shows' && this.organizeShows()) this.organizeLooseEpisodes(lib, found, existing, rootStats);
    this.status.found += found.length;

    // Batch DB writes into chunks of DB_BATCH_SIZE inside transactions so SQLite doesn't fsync per file.
    const pendingWrites: (() => void)[] = [];
    const flushWrites = () => {
      if (!pendingWrites.length) return;
      const batch = pendingWrites.splice(0, pendingWrites.length);
      this.inTransaction(() => {
        for (const write of batch) write();
      });
    };
    const queueWrite = (write: () => void) => {
      pendingWrites.push(write);
      if (pendingWrites.length >= DB_BATCH_SIZE) flushWrites();
    };
    const recordError = (info: { state: RootScanState; reason: string | null; errors: number } | undefined, msg: string) => {
      this.status.errors.push(msg);
      if (info) {
        info.errors++;
        if (info.state === 'online') {
          info.state = 'partial';
          info.reason = msg;
        }
      }
    };

    // Probe a few files at once; ffprobe is mostly I/O bound.
    let next = 0;
    let abandoned = false;
    const worker = async () => {
      while (next < found.length) {
        const f = found[next++];
        if (turns.due) await turns.next();
        await this.yieldIfBusy(flushWrites);
        if (!this.checkFolders(lib)) {
          // `f` was taken but not seen. Even if the folders are changed back, this scan can't tell what is missing.
          abandoned = true;
          return;
        }
        seen.add(f.file);
        const prev = existing.get(f.file);
        const info = rootMeta.get(f.root);
        if (gallery) {
          await pacer.step();
          if (prev && prev.size === f.size && prev.mtime === f.mtime) {
            this.status.processed++;
            continue;
          }
          try {
            const write = models
              ? await this.prepareModel(lib, f, prev?.id, albums)
              : await this.preparePhoto(lib, f, prev?.id, whole, albums);
            if (!write) {
              seen.delete(f.file);
            } else {
              queueWrite(() => {
                try {
                  write();
                  if (!prev) {
                    this.status.added++;
                    if (info) info.added++;
                  } else if (info) {
                    info.updated++;
                  }
                } catch {
                  recordError(info, models ? 'A 3D model could not be indexed.' : 'A photo could not be indexed.');
                }
              });
            }
          } catch {
            recordError(info, models ? 'A 3D model could not be indexed.' : 'A photo could not be indexed.');
          }
          this.status.processed++;
          continue;
        }
        try {
          if (prev && prev.size === f.size && prev.mtime === f.mtime) {
            // Unchanged media: skip DB writes when sidecars, poster and parsed metadata haven't changed.
            // For shows, still sync each series once per scan (via seriesCache) so a newly added show poster is picked up.
            const meta = describe(lib.type, f);
            const posterPath = findPoster(f, lib.type);
            const unchanged = this.sidecarsUnchanged(prev, meta, f.subtitles, posterPath);
            if (!unchanged) {
              queueWrite(() => {
                try {
                  this.refreshSidecars(prev.id, f, lib, meta, posterPath, seriesCache);
                } catch {
                  recordError(info, 'A video could not be indexed.');
                }
              });
            } else if (meta.kind === 'episode') {
              const key = sortTitle(meta.series!);
              const cached = seriesCache.get(key);
              if (!cached || cached.poster !== f.seriesPoster) {
                queueWrite(() => {
                  try {
                    const seriesId = this.seriesFor(lib, meta, f.seriesPoster, seriesCache);
                    if (seriesId !== (prev.series_id ?? null)) {
                      this.refreshSidecars(prev.id, f, lib, meta, posterPath, seriesCache);
                    }
                  } catch {
                    recordError(info, 'A video could not be indexed.');
                  }
                });
              }
            }
          } else {
            const probe = await this.ff.probe(f.file);
            queueWrite(() => {
              try {
                this.upsert(lib, f, probe, prev?.id, seriesCache);
                if (!prev) {
                  this.status.added++;
                  if (info) info.added++;
                } else if (info) {
                  info.updated++;
                }
              } catch {
                recordError(info, 'A video could not be indexed.');
              }
            });
          }
        } catch {
          recordError(info, 'A video could not be indexed.');
        }
        this.status.processed++;
      }
    };
    // Photos and models are read one at a time to keep the scan light; ffprobe on videos is mostly I/O bound.
    await Promise.all(Array.from({ length: gallery ? 1 : 4 }, worker));
    flushWrites();
    if (this.stopped || abandoned) return;

    const missing: { file: string; id: number; owner?: string }[] = [];
    const unreadable = unreadableDirs.map((dir) => insideOf(dir));
    for (const [file, { id }] of existing) {
      if (turns.due) await turns.next();
      if (!roots.length || seen.has(file)) continue;
      const owner = ownerOf(file);
      // A whole-computer library keeps files on a drive that is unplugged now, until it comes back.
      if (whole && !owner) continue;
      if (unreadable.some((inside) => inside(file))) {
        if (owner) rootMeta.get(owner)!.retained++;
        continue;
      }
      missing.push({ file, id, owner });
    }

    // A drive can disappear while ffprobe is working. Check again before deleting any rows: from the last check here
    // to the delete nothing awaits, so no request or drive change comes in between.
    const wentAway: ((file: string) => boolean)[] = [];
    for (const [root, stat] of rootStats) {
      const current = await fs.promises.stat(root).catch(() => null);
      if (current && sameFolder(stat, current)) continue;
      wentAway.push(insideOf(root));
      const info = rootMeta.get(root)!;
      info.state = 'offline';
      info.reason = 'The drive or folder went away during the scan.';
    }
    // A folder edit during the scan needs another pass before any entries are removed.
    if (!this.checkFolders(lib)) return;

    const removeIds: number[] = [];
    for (const { file, id, owner } of missing) {
      const kept = wentAway.some((inside) => inside(file));
      if (!kept) removeIds.push(id);
      if (owner) rootMeta.get(owner)![kept ? 'retained' : 'removed']++;
    }
    if (photos) this.catalog.finalizePhotoScan!(lib.id, removeIds);
    else if (models) this.catalog.finalizeModelScan!(lib.id, removeIds);
    else this.catalog.finalizeLibraryScan(lib.id, removeIds);
    this.status.removed += removeIds.length;

    const attemptAt = now();
    const records: RootScanRecord[] = roots.map((root) => {
      const info = rootMeta.get(root)!;
      return {
        libraryId: lib.id,
        root,
        state: info.state,
        lastAttemptAt: attemptAt,
        lastSuccessAt: info.state === 'online' ? attemptAt : null,
        added: info.added,
        updated: info.updated,
        removed: info.removed,
        retained: info.retained,
        reason: info.reason,
      };
    });
    this.catalog.saveRootScans?.(lib.id, records);
    this.status.roots = [
      ...this.status.roots.filter((r) => r.libraryId !== lib.id),
      ...records,
    ];
  }

  private checkFolders(lib: LibraryInfo) {
    const current = this.catalog.getLibrary(lib.id);
    if (!current || this.stopped) return false;
    if (current.paths.length === lib.paths.length && current.paths.every((root, i) => root === lib.paths[i])) return true;
    if (!this.queue.includes(lib.id)) this.queue.push(lib.id);
    return false;
  }

  private organizeLooseEpisodes(
    lib: LibraryInfo, found: FoundFile[], existing: Map<string, LibraryFileEntry>, roots: Map<string, fs.Stats>,
  ) {
    const relocate = this.catalog.relocateScannedItem?.bind(this.catalog);
    if (!relocate) return;
    const byFile = new Map(found.map((file) => [file.file, file]));
    const showFolders = new Map<string, Set<string>>();
    const subtitleUses = new Map<string, number>();
    for (const file of found) {
      for (const sub of file.subtitles) subtitleUses.set(sub.path, (subtitleUses.get(sub.path) ?? 0) + 1);
      const show = describe('shows', file);
      if (!show.seriesFolder) continue;
      const key = JSON.stringify([file.root, show.series!.toLowerCase(), show.seriesYear]);
      const folders = showFolders.get(key) ?? new Set<string>();
      folders.add(show.seriesFolder);
      showFolders.set(key, folders);
    }
    const otherRoots = this.catalog.listLibraryIds()
      .filter((id) => id !== lib.id)
      .flatMap((id) => this.catalog.getLibrary(id)?.paths ?? []);
    for (const file of found) {
      if (path.dirname(file.file) !== file.root || file.subtitles.some((sub) => subtitleUses.get(sub.path)! > 1)) continue;
      if (this.locks?.isLocked(file.file, lib.id)) continue;
      if (file.subtitles.some((sub) => this.locks?.isLocked(sub.path, lib.id))) continue;
      const episode = parseEpisodeName(path.basename(file.file));
      if (!episode.series || episode.episode === null) continue;
      const key = JSON.stringify([file.root, episode.series.toLowerCase(), episode.year]);
      const matches = showFolders.get(key);
      if (matches && matches.size > 1) continue;
      const name = safeShowFolder(episode.series, episode.year);
      if (!name) continue;
      const folder = matches?.values().next().value ?? path.join(file.root, name);
      if (this.locks?.isLocked(folder, lib.id)) continue;
      if (otherRoots.some((root) => root === file.root || root === folder || isInside(root, file.root) || isInside(folder, root))) continue;
      const target = path.join(folder, path.basename(file.file));
      try {
        const rootStat = roots.get(file.root);
        if (!rootStat || !sameFolder(rootStat, fs.statSync(file.root))) continue;
        if (!fs.existsSync(folder)) fs.mkdirSync(folder);
        if (!fs.lstatSync(folder).isDirectory()) continue;
        const poster = findPoster(file, 'shows');
        const images = listImages(fs.readdirSync(folder));
        const files = [...file.subtitles.map((sub) => sub.path), ...(poster ? [poster] : []), file.file];
        const previous = existing.get(file.file);
        moveEpisode(files, folder, () => {
          const destination = existing.get(target);
          if (previous && destination) throw new Error('Both copies are already indexed.');
          if (previous) {
            relocate(previous.id, target);
            existing.delete(file.file);
            existing.set(target, previous);
          }
        });
        byFile.delete(file.file);
        if (poster) images.set(path.basename(poster).toLowerCase(), path.basename(poster));
        const subtitles = new Map(byFile.get(target)?.subtitles.map((sub) => [sub.path, sub]));
        for (const sub of file.subtitles) {
          const moved = path.join(folder, path.basename(sub.path));
          subtitles.set(moved, { ...sub, path: moved });
        }
        byFile.set(target, {
          ...file, file: target, images,
          seriesPoster: findImage(folder, ['poster', 'folder', 'cover', 'show'], images),
          subtitles: [...subtitles.values()],
        });
      } catch {
        this.status.errors.push('A loose episode could not be moved. Check for an existing file or a read-only folder.');
      }
    }
    found.length = 0;
    for (const file of byFile.values()) found.push(file);
  }

  private sidecarsUnchanged(prev: LibraryFileEntry, meta: Described, subtitles: ExternalSubtitle[], posterPath: string | null): boolean {
    if (prev.external_subs === undefined || prev.title === undefined) return false;
    if (prev.external_subs !== JSON.stringify(subtitles)) return false;
    if ((prev.poster_path ?? null) !== posterPath) return false;
    if (prev.title !== meta.title) return false;
    if ((prev.year ?? null) !== meta.year) return false;
    if ((prev.season ?? null) !== meta.season) return false;
    if ((prev.episode ?? null) !== meta.episode) return false;
    return meta.kind === 'episode' ? prev.series_id != null : (prev.series_id ?? null) === null;
  }

  private upsert(lib: LibraryInfo, f: FoundFile, probe: ProbeResult, existingId: number | undefined, seriesCache: SeriesCache) {
    const video = primaryVideoStream(probe.streams);
    const audio = probe.streams.find((s) => s.codec_type === 'audio');
    const meta = describe(lib.type, f);
    this.catalog.upsertScannedItem(
      {
        libraryId: lib.id,
        seriesId: this.seriesFor(lib, meta, f.seriesPoster, seriesCache),
        kind: meta.kind,
        path: f.file,
        size: f.size,
        mtime: f.mtime,
        title: meta.title,
        sortTitle: itemSortTitle(meta, f),
        year: meta.year,
        season: meta.season,
        episode: meta.episode,
        duration: Number(probe.format.duration) || null,
        container: path.extname(f.file).slice(1).toLowerCase(),
        videoCodec: video?.codec_name ?? null,
        audioCodec: audio?.codec_name ?? null,
        width: video?.width ?? null,
        height: video?.height ?? null,
        bitrate: Number(probe.format.bit_rate) || null,
        probeStreams: probe.streams,
        formatName: probe.format.format_name,
        externalSubs: f.subtitles,
        posterPath: findPoster(f, lib.type),
      },
      existingId,
    );
  }

  /** Reads one picture's headers and returns its DB write closure. Null when a whole-computer search leaves it out as too small. */
  private async preparePhoto(
    lib: LibraryInfo,
    f: FoundFile,
    existingId: number | undefined,
    whole: boolean,
    albums: Map<string, number>,
  ): Promise<(() => void) | null> {
    const meta = await readPhotoMeta(f.file, f.size);
    if (meta.width === null || meta.height === null) {
      // Headers that this reader doesn't know: ask ffprobe, at the lowest priority.
      try {
        const probe = await this.ff.probe(f.file, { lowPriority: true });
        const video = probe.streams.find((s) => s.codec_type === 'video' && s.width && s.height);
        if (video) Object.assign(meta, { width: video.width, height: video.height });
      } catch {
        // Kept with no size: the viewer shows a format tile if nothing can decode it.
      }
    }
    const shown = displaySize(meta);
    if (whole && shown.width && shown.height && Math.min(shown.width, shown.height) < MIN_COMPUTER_PHOTO_SIDE) return null;
    const folder = path.dirname(f.file);
    return () => {
      let albumId = albums.get(folder);
      if (albumId === undefined) {
        albumId = this.catalog.ensureAlbum!(lib.id, f.root, folder);
        albums.set(folder, albumId);
      }
      this.catalog.upsertPhoto!({
        libraryId: lib.id, albumId, path: f.file, size: f.size, mtime: f.mtime, format: photoFormat(f.file),
        width: shown.width, height: shown.height, orientation: meta.orientation, takenAt: meta.takenAt, camera: meta.camera,
        preview: meta.preview,
      }, existingId);
    };
  }

  /**
   * Checks one 3D model's header bytes and returns its DB write closure. Only its first bytes are read,
   * to leave out files that share a model's extension, such as compilers' .obj files. Null when it isn't a model.
   */
  private async prepareModel(
    lib: LibraryInfo,
    f: FoundFile,
    existingId: number | undefined,
    albums: Map<string, number>,
  ): Promise<(() => void) | null> {
    const model = await looksLikeModel(f.file);
    if (model === null && existingId) throw new Error('An indexed model could not be read.'); // Kept: its drive may be gone.
    if (!model) return null;
    const folder = path.dirname(f.file);
    return () => {
      let albumId = albums.get(folder);
      if (albumId === undefined) {
        albumId = this.catalog.ensureAlbum!(lib.id, f.root, folder);
        albums.set(folder, albumId);
      }
      this.catalog.upsertModel!({ libraryId: lib.id, albumId, path: f.file, size: f.size, mtime: f.mtime, format: modelFormat(f.file) }, existingId);
    };
  }

  /** Cheap refresh for unchanged media: names, folders and sidecar files, without re-probing. */
  private refreshSidecars(
    id: number,
    f: FoundFile,
    lib: LibraryInfo,
    meta: Described,
    posterPath: string | null,
    seriesCache: SeriesCache,
  ) {
    this.catalog.refreshItemSidecars(id, {
      seriesId: this.seriesFor(lib, meta, f.seriesPoster, seriesCache),
      title: meta.title,
      sortTitle: itemSortTitle(meta, f),
      year: meta.year,
      season: meta.season,
      episode: meta.episode,
      externalSubs: f.subtitles,
      posterPath,
    });
  }

  private seriesFor(lib: LibraryInfo, meta: Described, poster: string | null, cache: SeriesCache): number | null {
    if (meta.kind !== 'episode') return null;
    const key = sortTitle(meta.series!);
    const cached = cache.get(key);
    if (cached && cached.poster === poster) return cached.id;
    const id = this.catalog.ensureSeries(lib.id, meta.series!, key, meta.seriesYear, meta.seriesFolder, poster);
    cache.set(key, { id, poster });
    return id;
  }
}

/** Episodes sort by file name within a season; movies by title. */
function itemSortTitle(meta: Described, f: FoundFile) {
  return meta.kind === 'episode' ? sortTitle(path.basename(f.file)) : sortTitle(meta.title);
}

function blankStatus(): ScanStatus {
  return { running: false, waitingForIdle: false, libraryId: null, libraryName: null, found: 0, processed: 0, added: 0, removed: 0, errors: [], roots: [], startedAt: null, finishedAt: null };
}

async function walk(
  root: string, dir: string, out: FoundFile[], errors: string[], unreadableDirs: string[], seen: Set<string>,
  seriesPoster: string | null | undefined,
  io: Concurrency,
  control?: { gate: () => Promise<void> | undefined; stopped: () => boolean },
): Promise<number> {
  if (control?.stopped()) return -1;
  const gate = control?.gate();
  if (gate) await gate;
  if (control?.stopped()) return -1;
  let entries: fs.Dirent[];
  try {
    entries = await io.run(() => fs.promises.readdir(dir, { withFileTypes: true }));
  } catch {
    if (root !== dir) errors.push('A library subfolder could not be read.');
    unreadableDirs.push(dir);
    return -1;
  }
  const names = entries.map((e) => e.name);
  const images = listImages(names);
  // In a shows library, the first folder below the root supplies the poster for all its episodes.
  if (dir !== root && seriesPoster === undefined) seriesPoster = findImage(dir, ['poster', 'folder', 'cover', 'show'], images);
  const subtitlesByVideo = new Map<string, ExternalSubtitle[]>();
  const subDirs: string[] = [];
  const videoEntries: { entry: fs.Dirent; name: string; full: string }[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
      subDirs.push(full);
    } else if (e.isFile() || e.isSymbolicLink()) {
      if (!VIDEO_EXTENSIONS.has(path.extname(e.name).toLowerCase())) continue;
      if (/(^|[-._\s])sample$/i.test(stripExt(e.name))) continue;
      videoEntries.push({ entry: e, name: e.name, full });
    }
  }
  await Promise.all(videoEntries.map(({ entry, name, full }) => io.run(async () => {
    try {
      const st = await fs.promises.stat(full);
      if (!st.isFile()) return;
      const base = stripExt(name);
      let subtitles = subtitlesByVideo.get(base);
      if (!subtitles) {
        subtitles = [];
        subtitlesByVideo.set(base, subtitles);
      }
      out.push({
        root, file: full, size: st.size, mtime: Math.floor(st.mtimeMs), subtitles, images, seriesPoster: seriesPoster ?? null,
      });
    } catch (err) {
      errors.push('A video file could not be read during the scan.');
      if (keepUnread(entry, err)) seen.add(full);
    }
  })));
  if (subtitlesByVideo.size) assignSubtitles(dir, names, subtitlesByVideo);
  await Promise.all(subDirs.map((full) => walk(root, full, out, errors, unreadableDirs, seen, seriesPoster, io, control)));
  return entries.length;
}

/**
 * Whether a file that its folder listed but that couldn't be read stays in the library until the next scan, with its
 * playback progress. It may be a drive that dropped out for a moment. Only a link to nothing counts as gone.
 */
function keepUnread(entry: fs.Dirent, err: unknown) {
  const { code } = err as NodeJS.ErrnoException;
  return !entry.isSymbolicLink() || (code !== 'ENOENT' && code !== 'ENOTDIR');
}

/**
 * Collects the pictures or models (by `extensions`) under a library root. It doesn't follow folder links, and rests
 * between bursts of work. A whole-computer search (`enter` given) also stays on the root's own disk: another disk is a root of its own. Returns how many entries the
 * root folder itself holds, or -1 if it can't be read.
 */
async function walkGallery(
  root: string, rootStat: fs.Stats, out: FoundFile[], errors: string[], unreadableDirs: string[], seen: Set<string>,
  opts: {
    extensions: Set<string>; enter?: (dir: string, name: string) => boolean; pace: () => Promise<void>;
    gate: () => Promise<void> | undefined; stopped?: () => boolean;
  },
): Promise<number> {
  const noImages = new Map<string, string>();
  const stack = [root];
  let rootEntries = -1;
  while (stack.length) {
    if (opts.stopped?.()) return -1;
    const dir = stack.pop()!;
    const gate = opts.gate();
    if (gate) await gate;
    if (opts.stopped?.()) return -1;
    await opts.pace();
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      if (dir === root) return -1;
      errors.push('A library subfolder could not be read.');
      unreadableDirs.push(dir);
      continue;
    }
    if (dir === root) rootEntries = entries.length;
    // Sorted so albums and photos are added in a stable order.
    entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (PHOTO_SKIP_DIRS.has(e.name.toLowerCase())) continue;
        if (opts.enter) {
          if (!opts.enter(dir, e.name)) continue;
          const st = await fs.promises.lstat(full).catch(() => null);
          if (!st) {
            unreadableDirs.push(full);
            continue;
          }
          // A whole-computer search walks each disk from its own root.
          if (st.dev !== rootStat.dev) continue;
        }
        stack.push(full);
      } else if (e.isFile() || e.isSymbolicLink()) {
        if (!opts.extensions.has(path.extname(e.name).toLowerCase())) continue;
        try {
          const st = await fs.promises.stat(full);
          if (!st.isFile()) continue;
          out.push({ root, file: full, size: st.size, mtime: Math.floor(st.mtimeMs), subtitles: [], images: noImages, seriesPoster: null });
        } catch (err) {
          errors.push('A file could not be read during the scan.');
          if (keepUnread(e, err)) seen.add(full);
        }
      }
    }
  }
  return rootEntries;
}

interface Described {
  kind: 'movie' | 'episode';
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  series: string | null;
  seriesYear: number | null;
  seriesFolder: string | null;
}

/** Work out what a file is from its name and the folders between it and the library root. */
export function describe(type: LibraryType, f: { root: string; file: string }): Described {
  const rel = path.relative(f.root, f.file);
  const dirs = rel.split(path.sep).slice(0, -1);
  const fileName = path.basename(f.file);

  if (type === 'movies') {
    let info = parseMovieName(fileName);
    // "Movies/Heat (1995)/heat.1080p.mkv": the folder name usually carries the clean title and year.
    const parent = dirs[dirs.length - 1];
    if (parent) {
      const fromDir = parseTitleAndYear(parent);
      if (fromDir.year && (!info.year || info.year === fromDir.year)) info = fromDir;
    }
    return { kind: 'movie', title: info.title, year: info.year, season: null, episode: null, series: null, seriesYear: null, seriesFolder: null };
  }

  const ep = parseEpisodeName(fileName);
  let season = ep.season;
  let seriesName: string | null = null;
  let seriesYear: number | null = null;
  let seriesFolder: string | null = null;
  if (dirs.length > 0) {
    // Shows/<Series>/<Season N>/file  or  Shows/<Series>/file
    const parsed = parseTitleAndYear(dirs[0]);
    seriesName = parsed.title;
    seriesYear = parsed.year;
    seriesFolder = path.join(f.root, dirs[0]);
    for (let i = dirs.length - 1; i >= 1 && season === null; i--) season = parseSeasonFolder(dirs[i]);
  } else {
    seriesName = ep.series;
    seriesYear = ep.year;
  }
  if (!seriesName) seriesName = cleanTitle(stripExt(fileName));
  if (season === null && ep.episode !== null) season = 1;

  let title = ep.episodeTitle ?? '';
  if (!title || sortTitle(title) === sortTitle(seriesName)) title = ep.episode !== null ? `Episode ${ep.episode}` : stripExt(fileName);
  return { kind: 'episode', title, year: seriesYear, season, episode: ep.episode, series: seriesName, seriesYear, seriesFolder };
}

function assignSubtitles(dir: string, names: string[], subtitlesByVideo: Map<string, ExternalSubtitle[]>) {
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!SUBTITLE_EXTENSIONS.has(ext) || ext === '.sub') continue;
    let base: string | undefined;
    for (const separator of name.matchAll(/[._\s-]/g)) {
      const prefix = name.slice(0, separator.index);
      if (subtitlesByVideo.has(prefix)) base = prefix;
    }
    if (base === undefined) continue;
    const { lang, forced } = subtitleLanguage(base, name);
    subtitlesByVideo.get(base)!.push({ path: path.join(dir, name), lang, forced, format: ext.slice(1) });
  }
}

function findPoster(f: FoundFile, type: LibraryType): string | null {
  const dir = path.dirname(f.file);
  const base = stripExt(path.basename(f.file));
  const bases = [base, `${base}-poster`, `${base}-thumb`];
  // Generic folder art only belongs to the movie when it has its own folder.
  if (type === 'movies' && path.resolve(dir) !== path.resolve(f.root)) bases.push('poster', 'folder', 'cover', 'movie');
  return findImage(dir, bases, f.images);
}

function findImage(dir: string, bases: string[], images: Map<string, string>): string | null {
  for (const b of bases) {
    for (const ext of IMAGE_EXTENSIONS) {
      const hit = images.get((b + ext).toLowerCase());
      if (hit) return path.join(dir, hit);
    }
  }
  return null;
}

function listImages(names: string[]) {
  const images = new Map<string, string>();
  for (const name of names) {
    const lower = name.toLowerCase();
    if (IMAGE_EXTENSIONS.includes(path.extname(lower))) images.set(lower, name);
  }
  return images;
}

export function isInside(root: string, file: string, p: path.PlatformPath = path) {
  const rel = p.relative(p.resolve(root), p.resolve(file));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel);
}

/** An empty, `.` or `..` part, or a separator at the end. */
const UNCLEAN = /[\\/]\.{0,2}(?:[\\/]|$)/;
/** `C:\...` or `\\server\share\...`, with only backslashes and no other colon. */
const PLAIN_WINDOWS = /^(?:[a-z]:|\\\\[^\\/:?.][^\\/:]*\\[^\\/:]+)\\[^/:]*$/i;

/** `isInside` for many files. A path that is plainly clean, as stored ones are, is compared as text, not resolved each time. */
export function insideOf(root: string, p: path.PlatformPath = path): (file: string) => boolean {
  const windows = p.sep === '\\';
  const fold = (s: string) => (windows ? s.toLowerCase() : s);
  const base = fold(p.resolve(root));
  const prefix = base.endsWith(p.sep) ? base : base + p.sep;
  const plain = (file: string) => (windows ? PLAIN_WINDOWS.test(file) && !UNCLEAN.test(file.slice(2)) : file.startsWith('/') && !UNCLEAN.test(file));
  // Other Windows roots, such as one without a drive, are left to isInside. The `_` stands for a file name.
  const rootIsPlain = plain(prefix + '_');
  return (file) => (rootIsPlain && plain(file) ? fold(file).startsWith(prefix) : isInside(root, file, p));
}

async function readRoot(root: string, expectedMount?: string) {
  const stat = await fs.promises.stat(root);
  if (!stat.isDirectory()) throw new Error('Library root is not a directory.');
  let mount: string | undefined;
  for (let dir = root, parent = path.dirname(dir); dir !== parent; dir = parent, parent = path.dirname(dir)) {
    if ((await fs.promises.stat(parent)).dev !== stat.dev) {
      mount = dir;
      break;
    }
  }
  if (expectedMount && mount !== expectedMount) throw new Error('Library drive is unmounted.');
  return { stat, mount };
}

function sameFolder(before: fs.Stats, after: fs.Stats) {
  return after.isDirectory() && before.dev === after.dev && before.ino === after.ino;
}

async function hasEntries(root: string) {
  try {
    const dir = await fs.promises.opendir(root);
    try {
      return !!(await dir.read());
    } finally {
      await dir.close();
    }
  } catch {
    return false;
  }
}

function safeShowFolder(title: string, year: number | null) {
  const clean = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 70).trimEnd();
  if (!clean) return null;
  const folder = year ? `${clean} (${year})` : clean;
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(folder) ? `_${folder}` : folder;
}

/**
 * Link all destinations with exclusive creation before updating the index or removing originals.
 * If interrupted after the index update, the next scan can finish removing the same-inode originals.
 */
function moveEpisode(files: string[], folder: string, commit: () => void) {
  const created: string[] = [];
  try {
    for (const source of files) {
      const original = fs.lstatSync(source);
      if (!original.isFile()) throw new Error('Expected a regular file.');
      const target = path.join(folder, path.basename(source));
      try {
        fs.linkSync(source, target);
        created.push(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const other = fs.lstatSync(target);
        if (!other.isFile() || other.dev !== original.dev || !original.ino || other.ino !== original.ino) throw err;
      }
    }
    commit();
  } catch (err) {
    for (const target of created.reverse()) {
      try { fs.unlinkSync(target); } catch {}
    }
    throw err;
  }
  for (const source of files) {
    try { fs.unlinkSync(source); } catch {
      // Keep the working destination indexed and retry cleanup on a later scan.
    }
  }
}
