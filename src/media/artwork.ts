import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { mediaInfo, parseExternalSubs, type Catalog, type ImageSource } from '../catalog.ts';
import type { ConfigStore } from '../config.ts';
import type { ItemRow } from '../db.ts';
import type { FFmpeg } from '../ffmpeg.ts';
import { HttpError, sendFile } from '../http.ts';
import type { Locks } from '../lock.ts';
import { cacheFileBatches, idsIn } from './cache-files.ts';

export type ArtworkLocks = Pick<Locks, 'hidden' | 'unscoped'>;

/** Limits concurrent ffmpeg helper jobs (thumbnails, subtitle extraction) and dedupes identical ones. */
export class JobPool {
  private active = 0;
  private waiting: (() => void)[] = [];
  private inflight = new Map<string, Promise<void>>();
  private size: number;
  constructor(size: number) {
    this.size = size;
  }

  get count() { return this.inflight.size; }

  get busy() {
    return this.inflight.size > 0;
  }

  run(key: string, fn: () => Promise<void>): Promise<void> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = (async () => {
      if (this.active >= this.size) await new Promise<void>((r) => this.waiting.push(r));
      this.active++;
      try {
        await fn();
      } finally {
        this.active--;
        this.waiting.shift()?.();
      }
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

/** Posters are shrunk to this width for cards and title pages. Files up to POSTER_KEEP_BYTES are sent as they are. */
const POSTER_WIDTH = 600;
const POSTER_KEEP_BYTES = 150 * 1024;

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Subtitles, thumbnails and posters, made with ffmpeg the first time they're asked for and then kept. */
export class Artwork {
  private catalog: Catalog;
  private ff: FFmpeg;
  private store: ConfigStore;
  private locks?: ArtworkLocks;
  private jobs = new JobPool(3);
  /** Poster shrinking runs in the background, one at a time, so it never holds up playback jobs. */
  private posterJobs = new JobPool(1);
  private previewJobs = new JobPool(2);
  paused = false;
  get previews() { return this.previewJobs.count; }
  private posterFailures = new Set<string>();

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore, locks?: ArtworkLocks) {
    this.catalog = catalog;
    this.ff = ff;
    this.store = store;
    this.locks = locks;
  }

  get busy() {
    return this.jobs.busy || this.posterJobs.busy || this.previewJobs.busy;
  }

  async subtitle(req: IncomingMessage, res: ServerResponse, item: ItemRow, key: string) {
    const track = mediaInfo(item).subtitles.find((s) => s.key === key);
    if (!track || track.kind !== 'text') throw new HttpError(404, 'That subtitle track is not available as text.');
    let input = item.path;
    let stream: number | null = Number(key.slice(1));
    if (track.external) {
      const ext = parseExternalSubs(item.external_subs)[stream];
      if (!ext) throw new HttpError(404, 'That subtitle track is not available as text.');
      input = ext.path;
      stream = null;
      if (this.locks?.hidden(input)) throw new HttpError(404, 'That subtitle track is not available as text.');
      const real = await fs.promises.realpath(input).catch(() => null);
      if (real && real !== input && this.locks?.hidden(real)) {
        throw new HttpError(404, 'That subtitle track is not available as text.');
      }
    }
    const out = this.store.path('cache', 'subs', `${item.id}-${key}-${item.mtime}.vtt`);
    if (!(await fileExists(out))) {
      try {
        await this.jobs.run(out, async () => {
          if (!(await fileExists(out))) await this.ff.toWebVtt(input, stream, out);
        });
      } catch (err) {
        throw new HttpError(500, (err as Error).message);
      }
    }
    sendFile(req, res, out, { type: 'text/vtt; charset=utf-8', cache: 'private, max-age=86400' });
  }

  async frame(req: IncomingMessage, res: ServerResponse, item: ImageSource, slot: number) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= 120 || !item.duration) throw new HttpError(400, 'Invalid frame.');
    const out = this.store.path('cache', 'thumbs', `seek-${item.id}-${item.mtime}-${slot}.jpg`);
    const time = item.duration * slot / 120;
    if (!(await fileExists(out))) {
      if (res.destroyed) return;
      try {
        await this.jobs.run(out, async () => {
          if (!(await fileExists(out))) await this.ff.thumbnail(item.path, time, out, 192);
        });
      } catch {
        throw new HttpError(404, 'Preview unavailable.');
      }
    }
    if (!res.destroyed) sendFile(req, res, out, { cache: 'private, max-age=86400' });
  }

  async itemImage(req: IncomingMessage, res: ServerResponse, item: ImageSource, animated = false) {
    if (animated && await this.preview(req, res, item)) return;
    const cache = animated ? 'private, max-age=60' : 'private, max-age=86400';
    if (item.poster_path && await this.poster(req, res, item.poster_path, cache)) return;
    const out = this.store.path('cache', 'thumbs', `item-${item.id}-${item.mtime}.jpg`);
    if (!(await fileExists(out))) {
      if (!(await fileExists(item.path))) throw new HttpError(404, 'No image for this item.');
      const at = item.duration ? Math.min(item.duration * 0.2, 600) : 5;
      try {
        await this.jobs.run(out, async () => {
          if (!(await fileExists(out))) await this.ff.thumbnail(item.path, at, out);
        });
      } catch (err) {
        console.error(`[thumbnail] item ${item.id}: ${(err as Error).message.replaceAll(item.path, '<file>')}`);
        throw new HttpError(404, 'No image for this item.');
      }
    }
    sendFile(req, res, out, { cache });
  }

  async seriesImage(req: IncomingMessage, res: ServerResponse, seriesId: number, animated = false) {
    const s = this.catalog.findSeriesImageSource(seriesId);
    if (!s) throw new HttpError(404, 'Series not found.');
    if (animated && s.firstEpisode && await this.preview(req, res, s.firstEpisode)) return;
    if (s.posterPath && await this.poster(req, res, s.posterPath, animated ? 'private, max-age=60' : 'private, max-age=86400')) return;
    const first = s.firstEpisode;
    if (!first) throw new HttpError(404, 'No image for this series.');
    return this.itemImage(req, res, first);
  }

  private async preview(req: IncomingMessage, res: ServerResponse, item: ImageSource) {
    const out = this.store.path('cache', 'thumbs', `preview-v2-${item.id}-${item.mtime}.gif`);
    if (!(await fileExists(out))) {
      if (this.paused || !(await fileExists(item.path))) return false;
      try {
        await this.previewJobs.run(out, async () => {
          if (!this.paused && !(await fileExists(out))) await this.ff.animatedThumbnail(item.path, item.duration, out);
        });
        if (!(await fileExists(out))) return false;
      } catch {
        return false;
      }
    }
    sendFile(req, res, out, { type: 'image/gif', cache: 'private, max-age=86400' });
    return true;
  }

  /**
   * Send a poster, preferring a cached copy shrunk to card size: poster files are often several megabytes,
   * which makes a page of cards slow on phones and remote connections. The first request gets the original
   * while the small copy is made in the background. Returns false when the file is gone or hidden.
   */
  private async poster(req: IncomingMessage, res: ServerResponse, file: string, cache: string): Promise<boolean> {
    if (this.locks?.hidden(file)) return false;
    let st: fs.Stats;
    try {
      const real = await fs.promises.realpath(file);
      if (real !== file && this.locks?.hidden(real)) return false;
      st = await fs.promises.stat(real);
      if (!st.isFile()) return false;
    } catch {
      return false;
    }
    if (st.size <= POSTER_KEEP_BYTES) {
      sendFile(req, res, file, { cache });
      return true;
    }
    // Named by a hash so cache file names don't reveal the library's folder names.
    const key = createHash('sha1').update(file).digest('hex').slice(0, 16);
    const out = this.store.path('cache', 'posters', `${key}-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}.jpg`);
    if (await fileExists(out)) {
      sendFile(req, res, out, { cache });
      return true;
    }
    if (!this.posterFailures.has(out)) {
      const enqueue = () => {
        this.posterJobs.run(out, () => this.ff.resizeImage(file, out, POSTER_WIDTH)).catch(() => this.posterFailures.add(out));
      };
      if (this.locks) this.locks.unscoped(enqueue);
      else enqueue();
    }
    sendFile(req, res, file, { cache: 'private, no-store' });
    return true;
  }

  /**
   * Removes stale temporary files and cached artwork/subtitles for removed items (or older than `maxAgeMs`).
   * `existing` answers which of the item ids found in file names are still in the library.
   * Never touches Whisper auto-caption files (`auto-*`, `whisper-*`) in `cache/subs`.
   */
  async pruneCache(existing?: (ids: Set<number>) => Set<number>, maxAgeMs = 30 * 24 * 60 * 60_000): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    const tempCutoff = Date.now() - 60 * 60_000;
    let removed = 0;

    const removeIf = async (file: string, shouldRemove: boolean) => {
      if (!shouldRemove) return;
      try {
        await fs.promises.rm(file, { force: true });
        removed++;
      } catch {}
    };

    const isStale = async (file: string, before: number) => {
      const st = await fs.promises.stat(file).catch(() => null);
      return !!st && st.isFile() && st.mtimeMs < before;
    };

    // 1. Thumbnails, seek frames, animated previews
    const thumbsDir = this.store.path('cache', 'thumbs');
    const thumbName = /^(?:item|seek|preview-v2)-(\d+)-/;
    for await (const names of cacheFileBatches(thumbsDir)) {
      const known = existing?.(idsIn(names, thumbName));
      for (const name of names) {
        const file = path.join(thumbsDir, name);
        if (name.includes('.tmp')) {
          await removeIf(file, await isStale(file, tempCutoff));
          continue;
        }
        const m = name.match(thumbName);
        if (m && known) {
          await removeIf(file, !known.has(Number(m[1])));
        } else if (maxAgeMs > 0) {
          await removeIf(file, await isStale(file, cutoff));
        }
      }
    }

    // 2. Extracted subtitle VTT caches (only Artwork's `<id>-<s|x><n>-<mtime>.vtt` and stale `.tmp`)
    const subsDir = this.store.path('cache', 'subs');
    const subName = /^(\d+)-[sx]\d+-\d+\.vtt$/;
    for await (const names of cacheFileBatches(subsDir)) {
      const known = existing?.(idsIn(names, subName));
      for (const name of names) {
        const file = path.join(subsDir, name);
        if (name.startsWith('auto-') || name.startsWith('whisper-')) continue;
        if (name.includes('.tmp')) {
          await removeIf(file, await isStale(file, tempCutoff));
          continue;
        }
        const m = name.match(subName);
        if (!m) continue;
        if (known) {
          await removeIf(file, !known.has(Number(m[1])));
        } else if (maxAgeMs > 0) {
          await removeIf(file, await isStale(file, cutoff));
        }
      }
    }

    // 3. Resized poster cache
    const postersDir = this.store.path('cache', 'posters');
    for await (const names of cacheFileBatches(postersDir)) {
      for (const name of names) {
        const file = path.join(postersDir, name);
        if (name.includes('.tmp')) {
          await removeIf(file, await isStale(file, tempCutoff));
        } else if (maxAgeMs > 0) {
          await removeIf(file, await isStale(file, cutoff));
        }
      }
    }
    this.posterFailures.clear();

    return removed;
  }
}
