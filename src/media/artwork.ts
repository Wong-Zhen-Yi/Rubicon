import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mediaInfo, parseExternalSubs, type Catalog, type ImageSource } from '../catalog.ts';
import type { ConfigStore } from '../config.ts';
import type { ItemRow } from '../db.ts';
import type { FFmpeg } from '../ffmpeg.ts';
import { HttpError, sendFile } from '../http.ts';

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

/** Subtitles, thumbnails and posters, made with ffmpeg the first time they're asked for and then kept. */
export class Artwork {
  private catalog: Catalog;
  private ff: FFmpeg;
  private store: ConfigStore;
  private jobs = new JobPool(3);
  /** Poster shrinking runs in the background, one at a time, so it never holds up playback jobs. */
  private posterJobs = new JobPool(1);
  private previewJobs = new JobPool(2);
  paused = false;
  get previews() { return this.previewJobs.count; }
  private posterFailures = new Set<string>();

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore) {
    this.catalog = catalog;
    this.ff = ff;
    this.store = store;
  }

  get busy() {
    return this.jobs.busy || this.posterJobs.busy || this.previewJobs.busy;
  }

  async subtitle(req: IncomingMessage, res: ServerResponse, item: ItemRow, key: string) {
    const track = mediaInfo(item).subtitles.find((s) => s.key === key);
    if (!track || track.kind !== 'text') throw new HttpError(404, 'That subtitle track is not available as text.');
    const out = this.store.path('cache', 'subs', `${item.id}-${key}-${item.mtime}.vtt`);
    if (!fs.existsSync(out)) {
      let input = item.path;
      let stream: number | null = Number(key.slice(1));
      if (track.external) {
        input = parseExternalSubs(item.external_subs)[stream].path;
        stream = null;
      }
      try {
        await this.jobs.run(out, () => this.ff.toWebVtt(input, stream, out));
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
    if (!fs.existsSync(out)) {
      try {
        await this.jobs.run(out, async () => {
          if (!res.destroyed) await this.ff.thumbnail(item.path, time, out, 192);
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
    if (item.poster_path && this.poster(req, res, item.poster_path, cache)) return;
    const out = this.store.path('cache', 'thumbs', `item-${item.id}-${item.mtime}.jpg`);
    if (!fs.existsSync(out)) {
      if (!fs.existsSync(item.path)) throw new HttpError(404, 'No image for this item.');
      const at = item.duration ? Math.min(item.duration * 0.2, 600) : 5;
      try {
        await this.jobs.run(out, () => this.ff.thumbnail(item.path, at, out));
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
    if (s.posterPath && this.poster(req, res, s.posterPath, animated ? 'private, max-age=60' : 'private, max-age=86400')) return;
    const first = s.firstEpisode;
    if (!first) throw new HttpError(404, 'No image for this series.');
    return this.itemImage(req, res, first);
  }

  private async preview(req: IncomingMessage, res: ServerResponse, item: ImageSource) {
    const out = this.store.path('cache', 'thumbs', `preview-v2-${item.id}-${item.mtime}.gif`);
    if (!fs.existsSync(out)) {
      if (this.paused || !fs.existsSync(item.path)) return false;
      try {
        await this.previewJobs.run(out, async () => {
          if (!this.paused) await this.ff.animatedThumbnail(item.path, item.duration, out);
        });
        if (!fs.existsSync(out)) return false;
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
   * while the small copy is made in the background. Returns false when the file is gone.
   */
  private poster(req: IncomingMessage, res: ServerResponse, file: string, cache: string): boolean {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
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
    if (fs.existsSync(out)) {
      sendFile(req, res, out, { cache });
      return true;
    }
    if (!this.posterFailures.has(out)) {
      this.posterJobs.run(out, () => this.ff.resizeImage(file, out, POSTER_WIDTH)).catch(() => this.posterFailures.add(out));
    }
    sendFile(req, res, file, { cache });
    return true;
  }
}
