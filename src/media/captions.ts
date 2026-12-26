import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { setImmediate as breathe, setTimeout as sleep } from 'node:timers/promises';
import { LowMemoryError, memoryForHeavy } from '../child-limits.ts';
import { mediaInfo, type Catalog, type MediaInfo, type SubtitleTrack } from '../catalog.ts';
import type { ConfigStore } from '../config.ts';
import type { ItemRow } from '../db.ts';
import { resolveHomebrewBinary, run, type FFmpeg } from '../ffmpeg.ts';
import type { Locks } from '../lock.ts';

export type CaptionLocks = Pick<Locks, 'isLocked' | 'unscoped'>;

const GENERATED: SubtitleTrack = {
  key: 'auto', kind: 'text', codec: 'webvtt', language: 'eng', title: 'Automatic English captions',
  forced: false, default: false, external: false,
};
const JOB_TIMEOUT = 12 * 60 * 60 * 1000;
const WAIT_POLL_MS = 15_000;
/** Movies looked at before the server gets a turn to answer requests. */
const MOVIES_PER_TURN = 50;

/** Backfills and caches English dialogue captions one movie at a time, entirely on this machine. */
export class Captions {
  private running: Promise<void> | null = null;
  private queued = false;
  private controller = new AbortController();
  private failed = new Set<string>();
  private problem = false;
  private catalog: Catalog;
  private ff: FFmpeg;
  private store: ConfigStore;
  private locks?: CaptionLocks;
  /** Whether pairing is going on, when no captions are made. */
  private quiet?: () => boolean;
  /** The movie being worked on; stopped while someone pairs a device and started again later. */
  private movie: AbortController | null = null;

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore, locks?: CaptionLocks, quiet?: () => boolean) {
    this.catalog = catalog;
    this.ff = ff;
    this.store = store;
    this.locks = locks;
    this.quiet = quiet;
  }

  readyFile(item: ItemRow) {
    if (item.kind !== 'movie') return null;
    const file = this.cacheFile(item);
    return fs.existsSync(file) ? file : null;
  }

  addTrack(item: ItemRow, media: MediaInfo) {
    if (item.kind !== 'movie' || !media.audio.length) return;
    if (this.readyFile(item)) {
      media.subtitles.push(GENERATED);
      return;
    }
    if (!this.store.config.autoCaptions || !this.store.config.captionModelPath) return;
    if (this.locks?.isLocked(item.path, item.library_id)) return;
    return this.problem || this.failed.has(this.cacheFile(item)) ? 'unavailable' as const : 'pending' as const;
  }

  paused = false;
  private completed = 0;
  private checked = 0;
  private total = 0;
  get activity() {
    return { running: !!this.running, checked: this.checked, total: this.total, completed: this.completed, failed: this.failed.size, problem: this.problem };
  }

  schedule() {
    if (this.paused) return;
    if (this.controller.signal.aborted) return;
    this.queued = true;
    if (this.running) return;
    const start = () => {
      this.running = (async () => {
        while (this.queued && !this.controller.signal.aborted) {
          this.queued = false;
          await this.generate();
        }
      })().finally(() => { this.running = null; });
    };
    if (this.locks) this.locks.unscoped(start);
    else start();
  }

  async stop() {
    this.controller.abort();
    this.movie?.abort();
    await this.running;
  }

  yieldToPairing() {
    this.movie?.abort();
  }

  /** Makes captions for one movie, waiting while someone pairs a device or memory is short. */
  private async makeCaptions(movie: ItemRow, audio: number, model: string, bin: string) {
    for (;;) {
      while (!this.controller.signal.aborted && !this.paused && (this.quiet?.() || !memoryForHeavy())) {
        await sleep(WAIT_POLL_MS, undefined, { signal: this.controller.signal, ref: false }).catch(() => {});
      }
      const attempt = this.movie = new AbortController();
      if (this.controller.signal.aborted || this.paused) return false;
      try {
        await this.generateMovie(movie, audio, model, bin, attempt.signal);
        return true;
      } catch (err) {
        if (this.controller.signal.aborted || !(attempt.signal.aborted || err instanceof LowMemoryError)) throw err;
      } finally {
        this.movie = null;
      }
    }
  }

  private cacheFile(item: ItemRow) {
    const key = createHash('sha256').update(JSON.stringify([item.path, item.size, item.mtime])).digest('hex').slice(0, 24);
    return this.store.path('cache', 'subs', `auto-${item.id}-${key}.vtt`);
  }

  private async generate() {
    const { autoCaptions, captionModelPath, whisperPath } = this.store.config;
    const signal = this.controller.signal;
    if (!autoCaptions || !captionModelPath) return;
    this.completed = this.checked = 0;
    this.failed.clear();
    this.problem = false;
    try {
      if (!fs.statSync(captionModelPath).isFile()) throw new Error('Expected a model file.');
      const bin = whisperPath || resolveHomebrewBinary('whisper-cli');
      const list = this.catalog.captionList().filter((m) => !this.locks?.isLocked(m.path, m.library_id));
      this.total = list.length;
      for (const [i, listed] of list.entries()) {
        if (i % MOVIES_PER_TURN === 0) await breathe();
        // Anything may have changed during a pause, and after a stop the database may be closed.
        if (this.paused || signal.aborted || !this.store.config.autoCaptions || this.store.config.captionModelPath !== captionModelPath || this.store.config.whisperPath !== whisperPath) return;
        const movie = this.catalog.findItem(listed.id);
        // Deleted or moved since the list was read. A scan that finds moved or new movies starts another pass when it ends.
        if (movie?.kind !== 'movie' || movie.path !== listed.path) continue;
        if (this.locks?.isLocked(movie.path, movie.library_id)) continue;
        if (this.readyFile(movie)) { this.checked++; continue; }
        const audio = mediaInfo(movie).audio;
        const track = audio.find((a) => a.default) ?? audio[0];
        if (!track || !fs.existsSync(movie.path)) { this.checked++; continue; }
        try {
          if (!(await this.makeCaptions(movie, track.index, captionModelPath, bin))) return;
          this.completed++;
        } catch (err) {
          if (signal.aborted) return;
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
          this.failed.add(this.cacheFile(movie));
        }
        this.checked++;
      }
    } catch {
      this.problem = true;
    }
  }

  private async generateMovie(movie: ItemRow, audio: number, model: string, bin: string, signal: AbortSignal) {
    const work = await fs.promises.mkdtemp(this.store.path('cache', 'subs', 'whisper-'));
    const wav = path.join(work, 'audio.wav');
    const output = path.join(work, 'english');
    try {
      const extract = await run(this.ff.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '2', '-protocol_whitelist', 'file,pipe', '-i', movie.path,
        '-map', `0:${audio}`, '-vn', '-sn', '-dn',
        '-af', 'aresample=16000:async=1:first_pts=0', '-ac', '1', '-c:a', 'pcm_s16le', wav,
      ], { timeoutMs: JOB_TIMEOUT, signal, lowPriority: true });
      if (extract.code !== 0 || signal.aborted) throw new Error('Audio extraction failed.');
      const whisperArgs = [
        '-m', model, '-f', wav, '-l', 'auto', '-tr', '-ovtt', '-of', output, '-np',
        // On macOS, let whisper.cpp use Apple Metal GPU acceleration; disable GPU elsewhere to avoid driver/VRAM contention.
        ...(process.platform === 'darwin' ? [] : ['-ng']),
        '-t', String(Math.min(4, Math.max(1, availableParallelism() - 1))),
      ];
      const result = await run(bin, whisperArgs, { timeoutMs: JOB_TIMEOUT, signal, heavy: true });
      if (result.code !== 0 || signal.aborted) throw new Error('Caption generation failed.');
      const vtt = await fs.promises.readFile(output + '.vtt', 'utf8').catch(() => '');
      if (!/^WEBVTT(?:\s|$)/.test(vtt)) throw new Error('Invalid caption output.');
      const current = this.catalog.findItem(movie.id);
      if (current && this.cacheFile(current) === this.cacheFile(movie)) {
        await fs.promises.rename(output + '.vtt', this.cacheFile(movie));
      }
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true });
    }
  }
}
