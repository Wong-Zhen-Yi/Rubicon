import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { ConfigStore } from '../config.ts';
import type { PhotoRow } from '../db.ts';
import { resolveHomebrewBinary, run, type FFmpeg } from '../ffmpeg.ts';
import { HttpError, sendFile } from '../http.ts';
import { BROWSER_PHOTO_FORMATS, RAW_PHOTO_FORMATS } from '../photo-meta.ts';
import { JobPool } from './artwork.ts';

/** Grid tiles: short side up to 360 px. Viewer placeholder: long side up to 1600 px. */
const THUMB = { s: 360, m: 1600 };
/** Pictures converted for the viewer are kept within this many pixels on their long side. */
const FULL_SIDE = 4096;

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
};

/** ffmpeg filters that turn a picture the way its EXIF orientation says. */
export function orientationFilter(orientation: number): string[] {
  return {
    2: ['hflip'], 3: ['hflip', 'vflip'], 4: ['vflip'], 5: ['transpose=0'], 6: ['transpose=1'], 7: ['transpose=3'], 8: ['transpose=2'],
  }[orientation] ?? [];
}

/** Short side at most `side`, never enlarged. */
const shortSide = (side: number) => `scale='if(gte(iw,ih),-2,min(iw,${side}))':'if(gte(iw,ih),min(ih,${side}),-2)'`;
/** Long side at most `side`, never enlarged. */
const longSide = (side: number) => `scale='if(gte(iw,ih),min(iw,${side}),-2)':'if(gte(iw,ih),-2,min(ih,${side}))'`;

/**
 * Photo thumbnails and full-size pictures. Made the first time someone looks, never during a scan, at low process
 * priority, two at a time. Pausing background work doesn't stop them: someone is waiting to see the picture. ffmpeg does the work; ImageMagick (`magick`) is tried when ffmpeg can't read a format.
 */
export class PhotoArt {
  private ff: FFmpeg;
  private store: ConfigStore;
  private jobs = new JobPool(2);
  private magick: Promise<string | null> | null = null;

  constructor(ff: FFmpeg, store: ConfigStore) {
    this.ff = ff;
    this.store = store;
  }

  get busy() {
    return this.jobs.busy;
  }

  get count() {
    return this.jobs.count;
  }

  private cached(photo: PhotoRow, kind: string) {
    return this.store.path('cache', 'photos', `${photo.id}-${photo.mtime}-${kind}.jpg`);
  }

  /** `versioned`: the address names the file's version (`?v=`), so the browser may keep it for a week. */
  async thumb(req: IncomingMessage, res: ServerResponse, photo: PhotoRow, size: 's' | 'm', versioned = true) {
    const out = this.cached(photo, size);
    if (!fs.existsSync(out)) {
      const scale = size === 's' ? shortSide(THUMB.s) : longSide(THUMB.m);
      await this.make(req, res, photo, out, scale, THUMB[size]);
    }
    if (!res.destroyed) sendFile(req, res, out, { type: 'image/jpeg', cache: versioned ? 'private, max-age=604800' : 'private, no-cache' });
  }

  async full(req: IncomingMessage, res: ServerResponse, photo: PhotoRow, download = false) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (download) {
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(photo.name)}`);
      return sendFile(req, res, photo.path, { type: TYPES[photo.format] ?? 'application/octet-stream', cache: 'private, max-age=86400' });
    }
    if (BROWSER_PHOTO_FORMATS.has(photo.format)) {
      return sendFile(req, res, photo.path, { type: TYPES[photo.format], cache: 'private, max-age=86400' });
    }
    const out = this.cached(photo, 'full');
    if (!fs.existsSync(out)) {
      await this.make(req, res, photo, out, longSide(FULL_SIDE), FULL_SIDE);
    }
    if (!res.destroyed) sendFile(req, res, out, { type: 'image/jpeg', cache: 'private, max-age=86400' });
  }

  /** Deletes cached pictures of photos that are gone or have changed. `current` maps photo id to file time. */
  async prune(current: Map<number, number>) {
    const dir = this.store.path('cache', 'photos');
    const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      const m = name.match(/^(\d+)-(\d+)-/);
      if (m && current.get(Number(m[1])) === Number(m[2])) continue;
      if (!m && !name.endsWith('.tmp.jpg') && !name.endsWith('.raw.jpg')) continue;
      await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  }

  private async make(req: IncomingMessage, res: ServerResponse, photo: PhotoRow, out: string, scale: string, side: number) {
    if (res.destroyed || req.destroyed) return;
    if (!fs.existsSync(photo.path)) throw new HttpError(404, 'That photo is no longer on disk.');
    try {
      await this.jobs.run(out, async () => {
        if (!fs.existsSync(out)) await this.render(photo, out, scale, side);
      });
    } catch {
      console.error(`[photo] ${photo.id}: a ${photo.format} picture could not be converted`);
      throw new HttpError(415, 'This picture’s format can’t be shown by this server.');
    }
    if (!fs.existsSync(out) && !res.destroyed) throw new HttpError(503, 'The picture is not ready yet.');
  }

  private async render(photo: PhotoRow, out: string, scale: string, side: number) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = `${out}.tmp.jpg`;
    // A RAW file's own preview is a plain JPEG, so it is copied out and converted like any other.
    let input = photo.path;
    let preview: string | null = null;
    if (RAW_PHOTO_FORMATS.has(photo.format) && photo.preview_offset !== null && photo.preview_length) {
      preview = `${out}.raw.jpg`;
      await copyRange(photo.path, preview, photo.preview_offset, photo.preview_length);
      input = preview;
    }
    try {
      const filters = [...orientationFilter(photo.orientation), scale].join(',');
      const r = await run(this.ff.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y', '-noautorotate', '-i', input, '-frames:v', '1', '-vf', filters,
        '-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg', tmp,
      ], { timeoutMs: 120000, lowPriority: true });
      if (r.code === 0 && fs.existsSync(tmp)) {
        fs.renameSync(tmp, out);
        return;
      }
      fs.rmSync(tmp, { force: true });
      const magick = await this.findMagick();
      if (magick && !preview) {
        // ImageMagick reads HEIC, RAW and others through its delegates, and turns the picture itself.
        const m = await run(magick, [
          `${photo.path}[0]`, '-auto-orient', '-resize', side === THUMB.s ? `${side}x${side}^>` : `${side}x${side}>`,
          '-quality', '88', `jpg:${tmp}`,
        ], { timeoutMs: 120000, lowPriority: true });
        if (m.code === 0 && fs.existsSync(tmp)) {
          fs.renameSync(tmp, out);
          return;
        }
        fs.rmSync(tmp, { force: true });
      }
      // On macOS, fall back to built-in sips (Apple ImageIO), which natively decodes HEIC and RAW with hardware acceleration.
      if (process.platform === 'darwin' && !preview) {
        const sipsArgs = sipsResizeArgs(photo, side);
        const s = await run('/usr/bin/sips', [
          '-s', 'format', 'jpeg', '-s', 'formatOptions', '88', ...sipsArgs, photo.path, '--out', tmp,
        ], { timeoutMs: 120000, lowPriority: true });
        if (s.code === 0 && fs.existsSync(tmp)) {
          fs.renameSync(tmp, out);
          return;
        }
      }
      throw new Error('could not convert the picture');
    } finally {
      fs.rmSync(tmp, { force: true });
      if (preview) fs.rmSync(preview, { force: true });
    }
  }

  /** ImageMagick 7's `magick`, when it is installed. Looked for once. */
  private findMagick() {
    const bin = resolveHomebrewBinary('magick');
    this.magick ??= run(bin, ['-version'], { timeoutMs: 5000 })
      .then((r) => (r.code === 0 ? bin : null), () => null);
    return this.magick;
  }
}

/** Build macOS `sips` resize arguments that match short-side (THUMB.s) or long-side limits without enlarging. */
export function sipsResizeArgs(photo: Pick<PhotoRow, 'width' | 'height'>, side: number): string[] {
  const w = photo.width ?? 0;
  const h = photo.height ?? 0;
  if (w > 0 && h > 0) {
    const short = Math.min(w, h);
    const long = Math.max(w, h);
    if (side === THUMB.s) {
      if (short <= side) return [];
      return ['-Z', String(Math.max(side, Math.round((long * side) / short)))];
    }
    if (long <= side) return [];
    return ['-Z', String(side)];
  }
  return ['-Z', String(side)];
}

async function copyRange(from: string, to: string, offset: number, length: number) {
  await new Promise<void>((resolve, reject) => {
    const read = fs.createReadStream(from, { start: offset, end: offset + length - 1 });
    const write = fs.createWriteStream(to);
    read.on('error', reject);
    write.on('error', reject);
    write.on('finish', resolve);
    read.pipe(write);
  });
}
