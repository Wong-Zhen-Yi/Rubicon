import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { LowMemoryError } from '../child-limits.ts';
import type { ConfigStore } from '../config.ts';
import type { ModelRow } from '../db.ts';
import { run, type FFmpeg } from '../ffmpeg.ts';
import { HttpError, sendFile } from '../http.ts';
import type { Locks } from '../lock.ts';
import { BLENDER_MODEL_FORMATS, blenderToGlbScript, findModelResource, read3mfThumbnail, readBlendThumbnail } from '../model-meta.ts';
import { JobPool } from './artwork.ts';
import { batches, cacheFileBatches, idsIn } from './cache-files.ts';
import { writeLightGlb } from './glb-light.ts';

export type ModelArtLocks = Pick<Locks, 'hidden' | 'isLocked'>;

/** Thumbnails are kept within this many pixels on their long side. */
const THUMB_SIDE = 512;
/** Animated turntable GIFs are kept within this many pixels on their long side. */
const ANIMATED_THUMB_SIDE = 320;
/** Frame rate of turntable GIFs made from browser-rendered frames. */
const TURNTABLE_FPS = 10;
/** Cap on frames accepted in one turntable upload, so a malformed stream can't tie up ffmpeg. */
const MAX_TURNTABLE_FRAMES = 60;
/** The biggest static thumbnail a browser may send. Its own renders are about 40 KB. */
export const MAX_THUMB_BYTES = 1024 * 1024;
/** The biggest animated thumbnail (GIF or MJPEG frame sequence) a browser may send. */
export const MAX_ANIMATED_THUMB_BYTES = 4 * 1024 * 1024;
/** Blender files bigger than this are converted only when someone opens them, not for a thumbnail. */
const QUICK_CONVERT_BYTES = 50 * 1024 * 1024;
/** Exporting and then saving leaves the Blender file slightly newer than a GLB that still matches it. */
const EXPORT_SLACK_MS = 2 * 60 * 1000;
/** Background behind models with a transparent preview, the colour of the app's tiles. */
const BACKDROP = '0x1d2027';

const TYPES: Record<string, string> = {
  '.gltf': 'model/gltf+json', '.glb': 'model/gltf-binary', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.jpe': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif',
};

/** Where Blender usually is when it isn't on PATH. */
function blenderCandidates(): string[] {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean) as string[];
    const out: string[] = [];
    for (const root of roots) {
      const base = path.join(root, 'Blender Foundation');
      let names: string[] = [];
      try {
        names = fs.readdirSync(base).sort().reverse();
      } catch {
        continue;
      }
      for (const n of names) out.push(path.join(base, n, 'blender.exe'));
    }
    return ['blender', ...out];
  }
  if (process.platform === 'darwin') {
    return ['blender', '/Applications/Blender.app/Contents/MacOS/Blender', '/opt/homebrew/bin/blender', '/usr/local/bin/blender'];
  }
  return ['blender', '/snap/bin/blender', '/usr/local/bin/blender'];
}

/**
 * 3D model files for the browser's viewer: the files themselves and the textures beside them, thumbnails, and
 * Blender files converted to glTF. Thumbnails come from the preview a file carries (Blender, 3MF) or are drawn by a
 * browser and sent back, since drawing 3D on the server would need a graphics card it may not have.
 */
export class ModelArt {
  private ff: FFmpeg;
  private store: ConfigStore;
  private locks?: ModelArtLocks;
  private jobs = new JobPool(2);
  /** Blender takes a few seconds and a lot of memory, so one conversion at a time. */
  private conversions = new JobPool(1);
  private lightCopies = new JobPool(2);
  /** Light copies that needn't or couldn't be made, by the path they would have had. */
  private asIs = new Set<string>();
  private blender: Promise<string | null> | null = null;
  /** Models known to carry no preview, by id, with the file time that was checked. */
  private noPreview = new Map<number, number>();
  /** Whether pairing is going on, when Blender is started only for a model someone opens. */
  private quiet?: () => boolean;

  constructor(ff: FFmpeg, store: ConfigStore, locks?: ModelArtLocks, quiet?: () => boolean) {
    this.ff = ff;
    this.store = store;
    this.locks = locks;
    this.quiet = quiet;
  }

  get busy() {
    return this.jobs.busy || this.conversions.busy || this.lightCopies.busy;
  }

  get count() {
    return this.jobs.count + this.conversions.count + this.lightCopies.count;
  }

  private cached(model: ModelRow, ext: 'jpg' | 'gif' | 'glb') {
    const suffix = ext === 'glb' ? '-b2.glb' : `.${ext}`;
    return this.store.path('cache', 'models', `${model.id}-${model.mtime}${suffix}`);
  }

  /**
   * The cached thumbnail, or one made from the preview inside the file. When `animated` is asked for, serves the
   * cached turntable GIF if present; falls back to the static preview only for Blender files when Blender is absent.
   */
  async thumb(req: IncomingMessage, res: ServerResponse, model: ModelRow, versioned = true, animated = false) {
    const locked = !!this.locks?.isLocked(model.path, model.library_id);
    const immutableCache = locked ? 'private, no-store' : versioned ? 'private, max-age=604800, immutable' : 'private, no-cache';
    const fallbackCache = locked ? 'private, no-store' : versioned ? 'private, max-age=604800' : 'private, no-cache';
    if (animated) {
      const gif = this.cached(model, 'gif');
      if (fs.existsSync(gif)) {
        if (!res.destroyed) sendFile(req, res, gif, { type: 'image/gif', cache: immutableCache });
        return;
      }
      if (!BLENDER_MODEL_FORMATS.has(model.format) || (await this.canConvert())) {
        throw new HttpError(404, 'This model has no animated thumbnail yet.');
      }
    }
    const out = this.cached(model, 'jpg');
    if (!fs.existsSync(out) && this.noPreview.get(model.id) !== model.mtime) {
      if (res.destroyed) return;
      await this.tryExtractPreview(model);
    }
    if (!fs.existsSync(out)) throw new HttpError(404, 'This model has no thumbnail yet.');
    if (!res.destroyed) sendFile(req, res, out, { type: 'image/jpeg', cache: animated ? fallbackCache : immutableCache });
  }

  /** Extracts an embedded preview from a .blend or .3mf file into the static JPEG cache if one exists. */
  async tryExtractPreview(model: ModelRow): Promise<boolean> {
    const out = this.cached(model, 'jpg');
    if (fs.existsSync(out)) return true;
    if (this.noPreview.get(model.id) === model.mtime) return false;
    try {
      await this.jobs.run(out, async () => {
        if (!fs.existsSync(out)) await this.fromPreview(model, out);
      });
    } catch {
      console.error(`[model] ${model.id}: the preview inside a ${model.format} file could not be read`);
    }
    if (fs.existsSync(out)) return true;
    this.noPreview.set(model.id, model.mtime);
    return false;
  }

  /** Whether a thumbnail is already there, so a browser knows not to draw one. */
  hasThumb(model: ModelRow) {
    return this.hasStaticThumb(model) || this.hasAnimatedThumb(model);
  }

  hasStaticThumb(model: ModelRow) {
    return fs.existsSync(this.cached(model, 'jpg'));
  }

  hasAnimatedThumb(model: ModelRow) {
    return fs.existsSync(this.cached(model, 'gif'));
  }

  /** Keeps a thumbnail a browser drew. It must be a JPEG; the server never decodes it, the browser only shows it. */
  async saveThumb(model: ModelRow, body: Buffer) {
    if (body.length < 4 || body.length > MAX_THUMB_BYTES || body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) {
      throw new HttpError(400, 'Send the thumbnail as a JPEG picture of at most 1 MB.');
    }
    const out = this.cached(model, 'jpg');
    await fs.promises.mkdir(path.dirname(out), { recursive: true });
    const tmp = `${out}.${process.pid}-${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, out);
    this.noPreview.delete(model.id);
  }

  /** Keeps an animated GIF thumbnail a browser drew. */
  async saveGifThumb(model: ModelRow, body: Buffer) {
    const head = body.subarray(0, 6).toString('latin1');
    if (body.length < 14 || body.length > MAX_ANIMATED_THUMB_BYTES || (head !== 'GIF87a' && head !== 'GIF89a')) {
      throw new HttpError(400, 'Send the thumbnail as a GIF of at most 4 MB.');
    }
    const out = this.cached(model, 'gif');
    await fs.promises.mkdir(path.dirname(out), { recursive: true });
    const tmp = `${out}.${process.pid}-${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, out);
    this.noPreview.delete(model.id);
  }

  /**
   * Turns a concatenated JPEG frame sequence drawn by a browser into a looping turntable GIF (and keeps the first
   * frame as the static JPEG thumbnail if there isn't one yet).
   */
  async saveTurntable(model: ModelRow, body: Buffer) {
    if (body.length < 4 || body.length > MAX_ANIMATED_THUMB_BYTES || body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) {
      throw new HttpError(400, 'Send the turntable as a JPEG frame sequence of at most 4 MB.');
    }
    const gifOut = this.cached(model, 'gif');
    const jpgOut = this.cached(model, 'jpg');
    await this.jobs.run(gifOut, async () => {
      await fs.promises.mkdir(path.dirname(gifOut), { recursive: true });
      const stamp = `${process.pid}-${Date.now()}`;
      const input = `${gifOut}.${stamp}.mjpeg`;
      const tmpGif = `${gifOut}.${stamp}.tmp.gif`;
      const tmpJpg = `${jpgOut}.${stamp}.tmp.jpg`;
      const needJpg = !fs.existsSync(jpgOut);
      const filter = [
        `[0:v]scale=w='min(iw,${ANIMATED_THUMB_SIDE})':h='min(ih,${ANIMATED_THUMB_SIDE})':force_original_aspect_ratio=decrease:flags=area,split[frames][colors]`,
        '[colors]palettegen=max_colors=256:stats_mode=diff[palette]',
        '[frames][palette]paletteuse=dither=sierra2_4a:diff_mode=rectangle[out]',
      ].join(';');
      try {
        await fs.promises.writeFile(input, body);
        const args = [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1', '-filter_complex_threads', '1',
          '-f', 'mjpeg', '-framerate', String(TURNTABLE_FPS), '-i', input,
          '-filter_complex', filter,
          '-map', '[out]', '-frames:v', String(MAX_TURNTABLE_FRAMES), '-loop', '0', tmpGif,
          ...(needJpg ? ['-map', '0:v', '-frames:v', '1', '-c:v', 'copy', tmpJpg] : []),
        ];
        const r = await run(this.ff.ffmpeg, args, { timeoutMs: 60000, lowPriority: true });
        if (r.code !== 0 || !fs.existsSync(tmpGif) || fs.statSync(tmpGif).size === 0) {
          throw new HttpError(400, 'Could not build an animated thumbnail from those frames.');
        }
        await fs.promises.rename(tmpGif, gifOut);
        if (needJpg && fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 0) {
          await fs.promises.rename(tmpJpg, jpgOut);
        }
        this.noPreview.delete(model.id);
      } finally {
        await fs.promises.rm(input, { force: true }).catch(() => {});
        await fs.promises.rm(tmpGif, { force: true }).catch(() => {});
        await fs.promises.rm(tmpJpg, { force: true }).catch(() => {});
      }
    });
  }

  /**
   * The model, or a file it loads from its own folder (`rel`). Nothing outside that folder, and only files a model
   * can use: buffers, materials and pictures.
   */
  async file(req: IncomingMessage, res: ServerResponse, model: ModelRow, rel: string) {
    const file = await findModelResource(model.path, rel);
    if (!file) throw new HttpError(404, 'That file is not beside this model.');
    const isModel = path.resolve(file) === path.resolve(model.path);
    // `file` is the real path. Locks carry the library's own path, which differs when the library is reached through
    // a link or a mapped drive, so both are checked.
    const folder = path.dirname(model.path);
    const named = isModel ? file : path.join(folder, path.relative(await fs.promises.realpath(folder), file));
    if (this.locks?.hidden(file) || this.locks?.hidden(named)) throw new HttpError(404, 'That file is not beside this model.');
    sendFile(req, res, file, {
      type: TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      cache: isModel ? 'private, max-age=86400' : 'private, no-cache',
    });
  }

  download(req: IncomingMessage, res: ServerResponse, model: ModelRow) {
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(model.name)}`);
    sendFile(req, res, model.path, { type: 'application/octet-stream', cache: 'private, max-age=86400' });
  }

  /**
   * A GLB to look at: the model itself, or for a Blender file the GLB exported beside it, or else one Blender makes
   * once. `light` sends a copy with smaller textures, made once and kept. `quick` is for thumbnails, which aren't worth
   * a long conversion. `compact` refuses thumbnails whose light copy is still too big for a phone or tablet.
   */
  async view(req: IncomingMessage, res: ServerResponse, model: ModelRow, { light = false, quick = false, compact = false } = {}) {
    const blend = BLENDER_MODEL_FORMATS.has(model.format);
    if (!blend && !(light && model.format === 'glb')) throw new HttpError(404, 'Open this model as it is.');
    const source = blend ? await this.blendSource(model, quick) : model.path;
    const file = light ? await this.lightCopy(model, source) : source;
    if (compact) {
      const st = await fs.promises.stat(file).catch(() => null);
      if (!st) throw new HttpError(404, 'That model is no longer on disk.');
      if (st.size > QUICK_CONVERT_BYTES) throw new HttpError(413, 'This model is too large for a mobile thumbnail.');
    }
    // Checked each time, since a GLB beside a Blender file can change on its own.
    if (!res.destroyed) await sendFile(req, res, file, { type: 'model/gltf-binary', cache: 'private, no-cache' });
  }

  private async blendSource(model: ModelRow, quick: boolean): Promise<string> {
    const exported = await this.exportedGlb(model);
    if (exported?.current) return exported.file;
    const out = this.cached(model, 'glb');
    if (fs.existsSync(out)) return out;
    // A phone that has just paired shows its Home page, which asks for every cover at once.
    if (quick && this.quiet?.()) throw new HttpError(503, 'Rubicon draws this cover later.');
    const blender = await this.findBlender();
    if (!blender) {
      if (exported) return exported.file;
      throw new HttpError(415, 'Install Blender on the server to open Blender files.');
    }
    if (!fs.existsSync(model.path)) throw new HttpError(404, 'That model is no longer on disk.');
    if (quick && model.size > QUICK_CONVERT_BYTES) throw new HttpError(413, 'This Blender file is converted when it is opened.');
    try {
      await this.conversions.run(out, async () => {
        if (!fs.existsSync(out)) await this.convert(blender, model, out);
      });
    } catch (err) {
      if (err instanceof LowMemoryError) throw new HttpError(503, err.message);
      console.error(`[model] ${model.id}: Blender could not convert the file`);
      throw new HttpError(415, 'Blender could not open this file.');
    }
    if (!fs.existsSync(out)) throw new HttpError(503, 'The model is not ready yet.');
    return out;
  }

  /** The GLB with the same name beside a Blender file, and whether it is as new as the Blender file. */
  private async exportedGlb(model: ModelRow): Promise<{ file: string; current: boolean } | null> {
    const file = `${model.path.slice(0, -path.extname(model.path).length)}.glb`;
    try {
      // Not through a link, which could lead out of the folder.
      const [glb, blend] = await Promise.all([fs.promises.lstat(file), fs.promises.stat(model.path)]);
      if (!glb.isFile() || this.locks?.hidden(file)) return null;
      return { file, current: glb.mtimeMs >= blend.mtimeMs - EXPORT_SLACK_MS };
    } catch {
      return null;
    }
  }

  /** `source` with smaller textures, or `source` itself when it is light already or can't be made lighter. */
  private async lightCopy(model: ModelRow, source: string): Promise<string> {
    const st = await fs.promises.stat(source).catch(() => null);
    if (!st) throw new HttpError(404, 'That model is no longer on disk.');
    const prefix = `${model.id}-${model.mtime}-light-`;
    const dir = this.store.path('cache', 'models');
    const out = path.join(dir, `${prefix}${Math.floor(st.mtimeMs)}.glb`);
    if (fs.existsSync(out)) return out;
    if (this.asIs.has(out)) return source;
    const tmp = `${out}.tmp`;
    try {
      await this.lightCopies.run(out, async () => {
        if (fs.existsSync(out)) return;
        await fs.promises.mkdir(dir, { recursive: true });
        if (!(await writeLightGlb(this.ff.ffmpeg, source, tmp))) {
          this.asIs.add(out);
          return;
        }
        // Copies of an earlier export go.
        for (const name of await fs.promises.readdir(dir)) {
          if (name.startsWith(prefix) && name.endsWith('.glb')) await fs.promises.rm(path.join(dir, name), { force: true });
        }
        await fs.promises.rename(tmp, out);
      });
    } catch {
      this.asIs.add(out);
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      console.error(`[model] ${model.id}: a lighter copy could not be made; sending the original`);
    }
    return fs.existsSync(out) ? out : source;
  }

  /** Whether the viewer can show this model. */
  async canView(model: ModelRow) {
    return !BLENDER_MODEL_FORMATS.has(model.format) || !!(await this.exportedGlb(model)) || this.canConvert();
  }

  /** Whether Blender files can be shown in 3D: Blender is installed on this computer. */
  async canConvert() {
    // Finding Blender means starting it. Say yes for now: a cover that can't be drawn yet is asked for again.
    if (!this.blender && this.quiet?.()) return true;
    return !!(await this.findBlender());
  }

  /** Forget the Blender found before, after its setting changes. */
  refreshPaths() {
    this.blender = null;
  }

  /** Deletes cached thumbnails and conversions of models that are gone or have changed. `versions` looks up models' file times by id. */
  async prune(versions: (ids: Set<number>) => Map<number, number>) {
    const dir = this.store.path('cache', 'models');
    for await (const names of cacheFileBatches(dir)) {
      const current = versions(idsIn(names, /^(\d+)-/));
      for (const name of names) {
        // Still being written.
        if (this.busy && name.includes('.tmp')) continue;
        const m = name.match(/^(\d+)-(\d+)(?:-b2)?(?:-light-\d+)?\.(jpg|gif|glb)$/);
        if (m && current.get(Number(m[1])) === Number(m[2]) && !(m[3] === 'glb' && !name.includes('-b2') && !name.includes('-light-'))) continue;
        await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
      }
    }
    for await (const ids of batches([...this.noPreview.keys()])) {
      const current = versions(new Set(ids));
      for (const id of ids) if (!current.has(id)) this.noPreview.delete(id);
    }
  }

  private async fromPreview(model: ModelRow, out: string) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = `${out}.tmp.jpg`;
    const input = `${out}.in`;
    let args: string[];
    if (model.format === 'blend') {
      const image = await readBlendThumbnail(model.path);
      if (!image) return;
      await fs.promises.writeFile(input, image.pixels);
      args = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${image.width}x${image.height}`, '-i', input];
    } else if (model.format === '3mf') {
      const bytes = await read3mfThumbnail(model.path);
      if (!bytes) return;
      await fs.promises.writeFile(input, bytes);
      args = ['-i', input];
    } else {
      return;
    }
    try {
      // Transparent previews are laid on the tile colour; a JPEG has no transparency.
      const scale = `scale='if(gte(iw,ih),min(iw,${THUMB_SIDE}),-2)':'if(gte(iw,ih),-2,min(ih,${THUMB_SIDE}))'`;
      const r = await run(this.ff.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1', '-filter_complex_threads', '1', ...args, '-frames:v', '1',
        '-filter_complex', `[0:v]format=rgba,split[a][b];[a]drawbox=c=${BACKDROP}@1:t=fill[bg];[bg][b]overlay=format=auto,${scale},format=yuvj420p`,
        '-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg', tmp,
      ], { timeoutMs: 60000, lowPriority: true });
      if (r.code === 0 && fs.existsSync(tmp)) fs.renameSync(tmp, out);
    } finally {
      fs.rmSync(tmp, { force: true });
      fs.rmSync(input, { force: true });
    }
  }

  private async convert(blender: string, model: ModelRow, out: string) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = `${out}.tmp.glb`;
    // Scripts saved in the file never run (--disable-autoexec): only this pose-preserving export runs.
    const script = blenderToGlbScript();
    try {
      const r = await run(blender, [
        '--background', '--factory-startup', '--disable-autoexec', '-noaudio', model.path, '--python-exit-code', '1', '--python-expr', script, '--', tmp,
      ], { timeoutMs: 5 * 60_000, heavy: true });
      if (r.code !== 0 || !fs.existsSync(tmp)) throw new Error('Blender failed');
      fs.renameSync(tmp, out);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** Blender from the settings, on PATH, or where its installer puts it. Looked for once. */
  private findBlender() {
    this.blender ??= (async () => {
      const configured = this.store.config.blenderPath?.trim();
      for (const bin of configured ? [configured] : blenderCandidates()) {
        try {
          const r = await run(bin, ['--background', '--factory-startup', '--version'], { timeoutMs: 30000, lowPriority: true });
          if (r.code === 0 && /Blender/.test(r.stdout.toString())) return bin;
        } catch {
          // Not this one.
        }
      }
      return null;
    })();
    return this.blender;
  }
}
