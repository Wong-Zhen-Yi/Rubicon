// HTTP routes for Rubicon Photo Studio (human web editor + local photo editing API).
// Enforces locked-folder boundaries on both library photos (via catalog.getPhoto) and local paths (via locks.hidden).
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, readBody, sendFile, type Router } from '../http.ts';
import {
  editPhotoFile,
  inferPhotoFormat,
  inspectPhotoFile,
  PHOTO_PRESETS,
  type PhotoEditRecipe,
} from '../photo-edit.ts';
import { resolveRealPath } from '../storage.ts';
import { intParam, requireLocal, route, type Deps } from './helpers.ts';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function registerPhotoStudioRoutes(r: Router, d: Deps) {
  const studioDir = () => {
    const dir = path.join(d.store.dataDir, 'studio-photo');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  route(r, 'GET /api/studio/photo/status', () => ({
    available: true,
    presets: [...PHOTO_PRESETS],
    formats: ['png', 'jpeg', 'webp', 'avif'],
  }));

  /** Upload a local photo from the browser into the studio scratch space for editing. */
  r.add('POST', '/api/studio/photo/upload', async (ctx) => {
    const rawName = (ctx.query.get('name') || 'photo.png').replace(/[^a-zA-Z0-9._-]+/g, '_');
    const ext = path.extname(rawName).toLowerCase() || '.png';
    if (!/^\.(png|jpg|jpeg|webp|gif|bmp|avif|tif|tiff)$/.test(ext)) {
      throw new HttpError(400, 'Unsupported photo format for upload.');
    }
    const buf = await readBody(ctx.req, MAX_UPLOAD_BYTES);
    if (!buf.length) throw new HttpError(400, 'Empty upload.');
    const id = `up_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    const dest = path.join(studioDir(), id);
    fs.writeFileSync(dest, buf);
    const info = await inspectPhotoFile(dest, { ffprobePath: d.store.config.ffprobePath });
    return {
      ok: true,
      uploadId: id,
      name: rawName,
      url: `/api/studio/photo/file/${encodeURIComponent(id)}`,
      info: {
        width: info.displayWidth,
        height: info.displayHeight,
        format: info.format,
        bytes: info.bytes,
      },
    };
  });

  /** Serve an uploaded or rendered studio photo file (strictly inside studio-photo/). */
  r.add('GET', '/api/studio/photo/file/:name', (ctx) => {
    const name = ctx.params.name;
    if (!/^[a-zA-Z0-9._-]{1,120}$/.test(name) || name === '.' || name === '..') throw new HttpError(400, 'Invalid studio photo filename.');
    const full = path.join(studioDir(), name);
    if (!fs.existsSync(full)) throw new HttpError(404, 'Studio photo not found.');
    const ext = path.extname(name).slice(1).toLowerCase();
    const type = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
      : ext === 'webp' ? 'image/webp'
      : ext === 'avif' ? 'image/avif'
      : 'image/png';
    if (ctx.query.get('download') === '1') {
      ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    }
    sendFile(ctx.req, ctx.res, full, { type, cache: 'private, no-cache' });
    return null;
  });

  /** Render an edited copy of a library photo (`photoId`), uploaded studio file (`uploadId`), or local path (`path`). */
  r.add('POST', '/api/studio/photo/render', async (ctx) => {
    const body = (await ctx.body()) as {
      photoId?: number;
      uploadId?: string;
      path?: string;
      saveBesideOriginal?: boolean;
      recipe?: PhotoEditRecipe;
    } | null;
    if (!body) throw new HttpError(400, 'Missing request body.');

    let inputPath: string;
    let baseName = 'edited-photo';

    if (typeof body.photoId === 'number' && Number.isInteger(body.photoId) && body.photoId > 0) {
      // Catalog enforces locked folders automatically!
      const photo = d.catalog.findPhoto(body.photoId);
      if (!photo) throw new HttpError(404, 'Photo not found.');
      inputPath = photo.path;
      baseName = path.basename(photo.name, path.extname(photo.name));
    } else if (typeof body.uploadId === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(body.uploadId) && body.uploadId !== '.' && body.uploadId !== '..') {
      const full = path.join(studioDir(), body.uploadId);
      if (!fs.existsSync(full)) throw new HttpError(404, 'Uploaded studio photo not found.');
      inputPath = full;
      baseName = path.basename(body.uploadId, path.extname(body.uploadId));
    } else if (typeof body.path === 'string' && body.path.trim()) {
      requireLocal(ctx, 'Editing arbitrary local file paths is only allowed from this computer.');
      const abs = path.resolve(body.path.trim());
      const real = await resolveRealPath(abs);
      if (d.locks.hidden(abs) || d.locks.hidden(real)) {
        throw new HttpError(404, 'Photo not found.');
      }
      inputPath = abs;
      baseName = path.basename(abs, path.extname(abs));
    } else {
      throw new HttpError(400, 'Provide photoId, uploadId, or local path.');
    }

    const recipe: PhotoEditRecipe = body.recipe && typeof body.recipe === 'object' ? body.recipe : {};
    const format = inferPhotoFormat(undefined, recipe.format);
    const ext = format === 'jpeg' ? 'jpg' : format;
    const safeBase = baseName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'photo';
    const outName = `${safeBase}-edit-${Date.now().toString(36)}.${ext}`;

    let outputPath = path.join(studioDir(), outName);
    let savedBeside: string | null = null;
    if (body.saveBesideOriginal) {
      requireLocal(ctx, 'Saving beside the original file is only allowed from this computer.');
      const dir = path.dirname(inputPath);
      const realDir = await resolveRealPath(dir);
      if (d.locks.hidden(dir) || d.locks.hidden(realDir)) {
        throw new HttpError(404, 'Target folder is not accessible.');
      }
      let candidate = path.join(dir, `${baseName} (edited).${ext}`);
      let n = 2;
      while (fs.existsSync(candidate)) {
        candidate = path.join(dir, `${baseName} (edited ${n++}).${ext}`);
      }
      outputPath = candidate;
      savedBeside = candidate;
    }

    try {
      const result = await editPhotoFile({
        ...recipe,
        inputPath,
        outputPath,
        overwrite: false,
        ffmpegPath: d.store.config.ffmpegPath,
        ffprobePath: d.store.config.ffprobePath,
      });

      // Also keep a downloadable studio copy if saved beside original
      let downloadUrl: string;
      if (savedBeside) {
        const mirror = path.join(studioDir(), outName);
        fs.copyFileSync(savedBeside, mirror);
        downloadUrl = `/api/studio/photo/file/${encodeURIComponent(outName)}?download=1`;
      } else {
        downloadUrl = `/api/studio/photo/file/${encodeURIComponent(outName)}?download=1`;
      }

      return {
        ok: true,
        url: `/api/studio/photo/file/${encodeURIComponent(outName)}`,
        downloadUrl,
        filename: `${safeBase}-edited.${ext}`,
        savedPath: ctx.local ? savedBeside : null,
        width: result.width,
        height: result.height,
        bytes: result.bytes,
        format: result.format,
        elapsedMs: result.elapsedMs,
      };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  /** Save a flattened Paint 3D / Photo Studio composite image (optionally beside a library photo). */
  r.add('POST', '/api/studio/photo/save-composite', async (ctx) => {
    const rawName = (ctx.query.get('name') || 'paint3d-export.png').replace(/[^a-zA-Z0-9._-]+/g, '_');
    const photoId = Number(ctx.query.get('photoId') || 0);
    const saveBesideOriginal = ctx.query.get('saveBesideOriginal') === '1';
    const ext = path.extname(rawName).toLowerCase() || '.png';
    if (!/^\.(png|jpg|jpeg|webp|avif)$/.test(ext)) {
      throw new HttpError(400, 'Unsupported export format.');
    }
    const buf = await readBody(ctx.req, MAX_UPLOAD_BYTES);
    if (!buf.length) throw new HttpError(400, 'Empty image payload.');

    const safeBase = path.basename(rawName, ext).slice(0, 60) || 'paint3d';
    const outName = `${safeBase}-${Date.now().toString(36)}${ext}`;
    const studioPath = path.join(studioDir(), outName);
    fs.writeFileSync(studioPath, buf);

    let savedBeside: string | null = null;
    if (saveBesideOriginal && Number.isInteger(photoId) && photoId > 0) {
      requireLocal(ctx, 'Saving beside the original file is only allowed from this computer.');
      const photo = d.catalog.findPhoto(photoId);
      if (!photo) throw new HttpError(404, 'Photo not found.');
      const dir = path.dirname(photo.path);
      const realDir = await resolveRealPath(dir);
      if (d.locks.hidden(dir) || d.locks.hidden(realDir)) {
        throw new HttpError(404, 'Target folder is not accessible.');
      }
      const origBase = path.basename(photo.name, path.extname(photo.name));
      let candidate = path.join(dir, `${origBase} (edited)${ext}`);
      let n = 2;
      while (fs.existsSync(candidate)) {
        candidate = path.join(dir, `${origBase} (edited ${n++})${ext}`);
      }
      fs.writeFileSync(candidate, buf);
      savedBeside = candidate;
    }

    return {
      ok: true,
      url: `/api/studio/photo/file/${encodeURIComponent(outName)}`,
      downloadUrl: `/api/studio/photo/file/${encodeURIComponent(outName)}?download=1`,
      filename: `${safeBase}${ext}`,
      savedPath: ctx.local ? savedBeside : null,
      bytes: buf.length,
    };
  });

  /** Quick metadata check for a library photo opened in Photo Studio. */
  route(r, 'GET /api/studio/photo/library/:id', async (ctx) => {
    const photo = d.catalog.findPhoto(intParam(ctx, 'id'));
    if (!photo) throw new HttpError(404, 'Photo not found.');
    return {
      id: photo.id,
      name: photo.name,
      width: photo.width,
      height: photo.height,
      format: photo.format,
      full: `/api/photos/${photo.id}/full`,
      thumb: `/api/photos/${photo.id}/thumb?size=m`,
    };
  });
}
