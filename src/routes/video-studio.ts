// HTTP routes for Rubicon's native Video Studio (OpenCutStudio rebuilt natively inside Rubicon).
// Stores projects under <dataDir>/studio-video/ and respects Rubicon's PIN-locked folders on library imports.
import path from 'node:path';
import { HttpError, readBody, sendFile, type Router } from '../http.ts';
import { VideoStudioEngine, type AudioEditOptions } from '../video-studio/engine.ts';
import type { VideoExportOptions, VideoOperation } from '../video-studio/model.ts';
import { requireLocal, route, type Deps } from './helpers.ts';

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

function mimeFor(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.mp4': return 'video/mp4';
    case '.webm': return 'video/webm';
    case '.mov': return 'video/quicktime';
    case '.mkv': return 'video/x-matroska';
    case '.wav': return 'audio/wav';
    case '.mp3': return 'audio/mpeg';
    case '.flac': return 'audio/flac';
    case '.ogg': return 'audio/ogg';
    case '.m4a': return 'audio/mp4';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    default: return 'application/octet-stream';
  }
}

export function registerVideoStudioRoutes(r: Router, d: Deps) {
  let engineInstance: VideoStudioEngine | null = null;
  const video = () => {
    if (!engineInstance) {
      engineInstance = new VideoStudioEngine(
        d.store.dataDir,
        () => d.store.config.ffmpegPath,
        () => d.store.config.ffprobePath,
      );
    }
    return engineInstance;
  };

  route(r, 'GET /api/studio/video/status', () => video().status());

  r.add('GET', '/api/studio/video/projects', () => ({
    projects: video().listProjects(),
  }));

  r.add('POST', '/api/studio/video/projects', async (ctx) => {
    const body = (await ctx.body().catch(() => null)) as { name?: string } | null;
    const project = video().createProject(typeof body?.name === 'string' ? body.name : 'Untitled Project');
    return { project, ...video().historyState(project.id) };
  });

  r.add('GET', '/api/studio/video/projects/:id', (ctx) => {
    const project = video().getProject(ctx.params.id);
    if (!project) throw new HttpError(404, 'Video Studio project not found.');
    return { project, ...video().historyState(project.id), jobs: video().listJobs(project.id) };
  });

  r.add('DELETE', '/api/studio/video/projects/:id', (ctx) => {
    if (!video().deleteProject(ctx.params.id)) throw new HttpError(404, 'Video Studio project not found.');
    return { ok: true };
  });

  r.add('POST', '/api/studio/video/projects/:id/ops', async (ctx) => {
    const body = (await ctx.body()) as { op?: VideoOperation; expectedRevision?: number } | null;
    if (!body?.op || typeof body.op !== 'object') throw new HttpError(400, 'Provide an "op" object.');
    try {
      return video().apply(
        ctx.params.id,
        body.op,
        typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(msg)) throw new HttpError(404, msg);
      if (/conflict/i.test(msg)) throw new HttpError(409, msg);
      throw new HttpError(400, msg);
    }
  });

  r.add('POST', '/api/studio/video/projects/:id/undo', (ctx) => {
    try {
      return video().undo(ctx.params.id);
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/video/projects/:id/redo', (ctx) => {
    try {
      return video().redo(ctx.params.id);
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('GET', '/api/studio/video/projects/:id/ocut', (ctx) => {
    const project = video().getProject(ctx.params.id);
    if (!project) throw new HttpError(404, 'Video Studio project not found.');
    const safe = project.name.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'project';
    ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${safe}.ocut`)}`);
    return project;
  });

  r.add('POST', '/api/studio/video/projects/import-ocut', async (ctx) => {
    const body = await ctx.body();
    try {
      const project = video().importOcut(body);
      return { project, ...video().historyState(project.id) };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  // Upload video/audio/image directly into a project
  r.add('POST', '/api/studio/video/projects/:id/media/upload', async (ctx) => {
    const rawName = (ctx.query.get('name') || 'clip.mp4').replace(/[^a-zA-Z0-9._ -]+/g, '_');
    const buf = await readBody(ctx.req, MAX_UPLOAD_BYTES);
    if (!buf.length) throw new HttpError(400, 'Empty media upload.');
    try {
      return await video().importBuffer(ctx.params.id, rawName, buf);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  // Send a movie or episode directly from the Rubicon Library into Video Studio (honors PIN-locked folders!)
  r.add('POST', '/api/studio/video/import-item', async (ctx) => {
    requireLocal(ctx, 'Sending library videos to Video Studio is only allowed from this computer.');
    const body = (await ctx.body()) as { itemId?: number; projectId?: string } | null;
    const itemId = Number(body?.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) throw new HttpError(400, 'Invalid itemId.');
    const item = d.catalog.findItem(itemId);
    if (!item) throw new HttpError(404, 'Video item not found.');
    const project = body?.projectId ? video().getProject(body.projectId) : video().ensureDefaultProject();
    if (!project) throw new HttpError(404, 'Video Studio project not found.');
    try {
      const res = await video().importLocalFile(project.id, item.path, item.title || path.basename(item.path));
      return { ok: true, itemId: item.id, projectId: project.id, ...res };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('GET', '/api/studio/video/projects/:id/media/:file', (ctx) => {
    const full = video().mediaFilePath(ctx.params.id, ctx.params.file);
    if (!full) throw new HttpError(404, 'Media file not found.');
    sendFile(ctx.req, ctx.res, full, { type: mimeFor(ctx.params.file), cache: 'private, max-age=3600' });
    return null;
  });

  r.add('GET', '/api/studio/video/projects/:id/thumbs/:file', (ctx) => {
    const full = video().thumbFilePath(ctx.params.id, ctx.params.file);
    if (!full) throw new HttpError(404, 'Thumbnail not found.');
    sendFile(ctx.req, ctx.res, full, { type: 'image/jpeg', cache: 'private, max-age=3600' });
    return null;
  });

  r.add('POST', '/api/studio/video/projects/:id/audio/analyze', async (ctx) => {
    try {
      return await video().analyzeAudio(ctx.params.id);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/video/projects/:id/audio/edit', async (ctx) => {
    const body = (await ctx.body()) as AudioEditOptions | null;
    if (!body?.mediaId) throw new HttpError(400, 'Provide mediaId.');
    try {
      return await video().editAudioMedia(ctx.params.id, body);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/video/projects/:id/export', async (ctx) => {
    const body = (await ctx.body().catch(() => null)) as VideoExportOptions | null;
    try {
      const job = video().startExport(ctx.params.id, body ?? {});
      return { ok: true, job };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('GET', '/api/studio/video/projects/:id/jobs', (ctx) => ({
    jobs: video().listJobs(ctx.params.id),
  }));

  r.add('POST', '/api/studio/video/jobs/:jobId/cancel', (ctx) => ({
    ok: video().cancelJob(ctx.params.jobId),
    job: video().getJob(ctx.params.jobId),
  }));

  r.add('GET', '/api/studio/video/projects/:id/exports/:file', (ctx) => {
    const full = video().exportFilePath(ctx.params.id, ctx.params.file);
    if (!full) throw new HttpError(404, 'Export file not found.');
    if (ctx.query.get('download') === '1') {
      ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(ctx.params.file)}`);
    }
    sendFile(ctx.req, ctx.res, full, { type: mimeFor(ctx.params.file), cache: 'private, no-cache' });
    return null;
  });

  r.add('GET', '/api/studio/video/events', (ctx) => {
    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    ctx.keepOpen();
    ctx.res.write(': connected\n\n');
    const unsub = video().subscribe((ev) => {
      if (!ctx.res.destroyed) ctx.res.write(`data: ${JSON.stringify(ev)}\n\n`);
    });
    const ping = setInterval(() => {
      if (!ctx.res.destroyed) ctx.res.write(': ping\n\n');
    }, 25_000).unref();
    ctx.req.on('close', () => {
      clearInterval(ping);
      unsub();
    });
    return null;
  });
}
