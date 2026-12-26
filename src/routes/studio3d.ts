// HTTP routes for Rubicon 3D Studio (human web workspace + live SSE sync + REST API).
// Operates strictly on <dataDir>/studio3d/ projects; never reads or leaks private media libraries.
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, sendFile, type Router } from '../http.ts';
import { makeFileArtifact, type LiveJobReporter } from '../live-jobs.ts';
import {
  evalBobPipe,
  findBlenderBinary,
  findBobBinary,
  Studio3DStore,
} from '../studio3d/engine.ts';
import {
  compileSceneToPipe,
  MATERIAL_PRESETS,
  SHADER_KINDS,
  STUDIO3D_PRESETS,
  studio3dSpec,
  type Studio3DOp,
  type Studio3DPresetName,
} from '../studio3d/scene.ts';
import { route, type Deps } from './helpers.ts';

export function registerStudio3DRoutes(r: Router, d: Deps, liveJobs?: LiveJobReporter) {
  let storeInstance: Studio3DStore | null = null;
  const studio = () => {
    if (!storeInstance) storeInstance = new Studio3DStore(d.store.dataDir);
    return storeInstance;
  };

  route(r, 'GET /api/studio/3d/status', () => ({
    bobAvailable: Boolean(findBobBinary()),
    blenderAvailable: Boolean(findBlenderBinary(d.store.config.blenderPath)),
    presets: [...STUDIO3D_PRESETS],
    materials: [...MATERIAL_PRESETS],
    shaders: [...SHADER_KINDS],
    spec: studio3dSpec(),
  }));

  route(r, 'GET /api/studio/3d/projects', () => ({
    projects: studio().list(),
  }));

  route(r, 'POST /api/studio/3d/projects', async (_ctx, body) => {
    const reqBody = await body();
    const scene = studio().create({
      name: typeof reqBody.name === 'string' && reqBody.name.trim() ? reqBody.name.trim() : undefined,
      preset: reqBody.preset as Studio3DPresetName | undefined,
    });
    const { pipe } = compileSceneToPipe(scene);
    return { scene, pipe, ...studio().historyState(scene.id) };
  });

  route(r, 'GET /api/studio/3d/projects/:id', (ctx) => {
    const scene = studio().get(ctx.params.id);
    if (!scene) throw new HttpError(404, '3D Studio project not found.');
    const { pipe } = compileSceneToPipe(scene);
    return { scene, pipe, ...studio().historyState(scene.id) };
  });

  route(r, 'DELETE /api/studio/3d/projects/:id', (ctx) => {
    if (!studio().delete(ctx.params.id)) throw new HttpError(404, '3D Studio project not found.');
    return { ok: true };
  });

  r.add('POST', '/api/studio/3d/projects/:id/ops', async (ctx) => {
    const body = (await ctx.body()) as { op?: Studio3DOp; ops?: Studio3DOp[]; expectedRevision?: number } | null;
    const ops = Array.isArray(body?.ops) ? body.ops : body?.op ? [body.op] : [];
    if (!ops.length) throw new HttpError(400, 'Provide "op" or "ops".');
    try {
      const out = studio().apply(ctx.params.id, ops, typeof body?.expectedRevision === 'number' ? body.expectedRevision : undefined);
      const { pipe } = compileSceneToPipe(out.scene);
      return { ...out, pipe };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not found/i.test(msg)) throw new HttpError(404, msg);
      if (/revision conflict/i.test(msg)) throw new HttpError(409, msg);
      throw new HttpError(400, msg);
    }
  });

  r.add('POST', '/api/studio/3d/projects/:id/undo', (ctx) => {
    try {
      const out = studio().undo(ctx.params.id);
      const { pipe } = compileSceneToPipe(out.scene);
      return { ...out, pipe };
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/3d/projects/:id/redo', (ctx) => {
    try {
      const out = studio().redo(ctx.params.id);
      const { pipe } = compileSceneToPipe(out.scene);
      return { ...out, pipe };
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/3d/projects/:id/build', async (ctx) => {
    const body = (await ctx.body().catch(() => null)) as { solid?: boolean } | null;
    const scene = studio().get(ctx.params.id);
    if (!scene) throw new HttpError(404, '3D Studio project not found.');
    const live = liveJobs?.startJob({
      kind: 'studio3d_build',
      label: `3D Studio build: ${scene.name}`,
      lane: 'local_light',
      estimatedMemMb: 256,
      progress: `Building rev ${scene.revision}`,
    });
    const t0 = performance.now();
    try {
      const built = await studio().buildPreview(ctx.params.id, Boolean(body?.solid));
      const glbUrl = `/api/studio/3d/projects/${encodeURIComponent(scene.id)}/preview.glb?r=${scene.revision}`;
      if (live) {
        const art = makeFileArtifact(built.glbPath, `${scene.name}.glb`);
        liveJobs?.finishJob(live.id, built.eval.ok ? 'done' : 'failed', {
          elapsedMs: performance.now() - t0,
          error: built.eval.error,
          artifacts: art ? [{ ...art, url: glbUrl }] : undefined,
        });
      }
      return {
        ok: built.eval.ok,
        revision: scene.revision,
        glbUrl,
        eval: built.eval,
      };
    } catch (err) {
      if (live) liveJobs?.finishJob(live.id, 'failed', { elapsedMs: performance.now() - t0, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  });

  r.add('GET', '/api/studio/3d/projects/:id/preview.glb', async (ctx) => {
    const scene = studio().get(ctx.params.id);
    if (!scene) throw new HttpError(404, '3D Studio project not found.');
    const built = await studio().buildPreview(ctx.params.id, false);
    if (!built.eval.ok || !fs.existsSync(built.glbPath)) {
      throw new HttpError(400, built.eval.error || 'Could not build 3D preview.');
    }
    sendFile(ctx.req, ctx.res, built.glbPath, { type: 'model/gltf-binary', cache: 'private, no-cache' });
    return null;
  });

  r.add('POST', '/api/studio/3d/projects/:id/render', async (ctx) => {
    const body = (await ctx.body().catch(() => null)) as { width?: number; height?: number; spp?: number; format?: 'png' | 'gif' } | null;
    const scene = studio().get(ctx.params.id);
    if (!scene) throw new HttpError(404, '3D Studio project not found.');
    const fmt = body?.format === 'gif' ? 'gif' : 'png';
    const live = liveJobs?.startJob({
      kind: 'studio3d_render',
      label: `3D Studio render: ${scene.name} (.${fmt})`,
      lane: 'local_heavy',
      estimatedMemMb: fmt === 'gif' ? 1280 : 768,
      progress: fmt === 'gif' ? 'Rendering turntable animation…' : 'Path-tracing scene…',
    });
    const t0 = performance.now();
    try {
      const out = await studio().renderProject(ctx.params.id, {
        width: typeof body?.width === 'number' ? body.width : undefined,
        height: typeof body?.height === 'number' ? body.height : undefined,
        spp: typeof body?.spp === 'number' ? body.spp : undefined,
        format: fmt,
      });
      const file = path.basename(out.renderPath);
      const url = `/api/studio/3d/projects/${encodeURIComponent(scene.id)}/renders/${encodeURIComponent(file)}`;
      if (live) {
        const art = makeFileArtifact(out.renderPath, file);
        liveJobs?.finishJob(live.id, 'done', {
          elapsedMs: performance.now() - t0,
          artifacts: art ? [{ ...art, url }] : undefined,
        });
      }
      return {
        ok: true,
        url,
        filename: file,
        elapsedMs: out.eval.elapsedMs,
        parts: out.eval.parts,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (live) liveJobs?.finishJob(live.id, 'failed', { elapsedMs: performance.now() - t0, error: msg });
      throw new HttpError(400, msg);
    }
  });

  r.add('GET', '/api/studio/3d/projects/:id/renders/:file', (ctx) => {
    if (!studio().get(ctx.params.id)) throw new HttpError(404, '3D Studio project not found.');
    const file = ctx.params.file;
    if (!/^[a-zA-Z0-9._-]{1,120}\.(png|gif)$/.test(file)) throw new HttpError(400, 'Invalid render filename.');
    const full = path.join(d.store.dataDir, 'studio3d', 'cache', file);
    if (!fs.existsSync(full)) throw new HttpError(404, 'Render not found.');
    const type = file.endsWith('.gif') ? 'image/gif' : 'image/png';
    sendFile(ctx.req, ctx.res, full, { type, cache: 'private, max-age=3600' });
    return null;
  });

  r.add('GET', '/api/studio/3d/projects/:id/export/:format', async (ctx) => {
    const fmt = ctx.params.format;
    if (fmt !== 'glb' && fmt !== 'stl' && fmt !== 'obj' && fmt !== 'pipe' && fmt !== 'blend') {
      throw new HttpError(400, 'Export format must be glb, stl, obj, pipe, or blend.');
    }
    try {
      const out = await studio().exportProject(ctx.params.id, fmt, { blenderPath: d.store.config.blenderPath });
      ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`);
      sendFile(ctx.req, ctx.res, out.filePath, { type: out.mimeType, cache: 'private, no-cache' });
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(/not found/i.test(msg) ? 404 : 400, msg);
    }
  });

  /** Direct Bob-Pipe quick evaluation endpoint for the live code playground. */
  r.add('POST', '/api/studio/3d/pipe/check', async (ctx) => {
    const body = (await ctx.body()) as { pipe?: string; solid?: boolean } | null;
    if (!body?.pipe || typeof body.pipe !== 'string') throw new HttpError(400, 'Provide "pipe" script string.');
    return evalBobPipe({ pipe: body.pipe, solid: Boolean(body.solid) });
  });

  /** SSE stream so UI updates live whenever an external agent or another tab edits a 3D Studio project. */
  r.add('GET', '/api/studio/3d/events', (ctx) => {
    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    ctx.keepOpen();
    ctx.res.write(': connected\n\n');
    const unsub = studio().subscribe((ev) => {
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
