// HTTP routes for Rubicon Broadcast Studio (OBS Suite).
// Operates strictly inside <dataDir>/studio-obs/; host-only for FFmpeg broadcast/stream keys/remux.
import path from 'node:path';
import { HttpError, readBody, sendFile, type Router } from '../http.ts';
import {
  exportObsStudioJson,
  OBS_RECORD_FORMATS,
  ObsStudioStore,
  type ObsCommand,
  type ObsProfile,
  type ObsRecordFormat,
  type ObsSceneCollection,
  type ObsWorkspaceState,
} from '../studio-obs.ts';
import { requireLocal, route, type Deps } from './helpers.ts';

const MAX_UPLOAD_BYTES = 250 * 1024 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

function mimeForFile(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.mp4': return 'video/mp4';
    case '.webm': return 'video/webm';
    case '.mkv': return 'video/x-matroska';
    case '.mov': return 'video/quicktime';
    case '.gif': return 'image/gif';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.svg': return 'image/svg+xml';
    case '.mp3': return 'audio/mpeg';
    case '.wav': return 'audio/wav';
    case '.ogg': return 'audio/ogg';
    case '.m4a': return 'audio/mp4';
    case '.m3u8': return 'application/vnd.apple.mpegurl';
    case '.ts': return 'video/mp2t';
    default: return 'application/octet-stream';
  }
}

export function registerObsStudioRoutes(r: Router, d: Deps) {
  let storeInstance: ObsStudioStore | null = null;
  const obs = () => {
    if (!storeInstance) {
      storeInstance = new ObsStudioStore(d.store.dataDir, () => d.store.config, d.ff);
    }
    return storeInstance;
  };

  route(r, 'GET /api/studio/obs/status', (ctx) => obs().status(ctx.local));

  r.add('PUT', '/api/studio/obs/state', async (ctx) => {
    const body = (await ctx.body()) as Partial<ObsWorkspaceState> | null;
    if (!body || typeof body !== 'object') throw new HttpError(400, 'Invalid state payload.');
    return { state: obs().updateState(body) };
  });

  r.add('POST', '/api/studio/obs/command', async (ctx) => {
    const body = (await ctx.body()) as ObsCommand | null;
    if (!body || typeof body.action !== 'string') throw new HttpError(400, 'Provide a valid OBS command action.');
    return obs().dispatchCommand(body);
  });

  // ---------- Scene Collections ----------

  route(r, 'GET /api/studio/obs/collections', () => ({
    collections: obs().listCollections(),
  }));

  route(r, 'POST /api/studio/obs/collections', async (_ctx, body) => {
    const req = await body();
    const tpl = req.template === 'minimal' || req.template === 'podcast' || req.template === 'gaming'
      ? req.template
      : 'default';
    try {
      const collection = obs().createCollection({
        name: req.name,
        template: tpl,
        duplicateFromId: req.duplicateFromId,
      });
      return { collection, ...obs().historyState(collection.id) };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  route(r, 'GET /api/studio/obs/collections/:id', (ctx) => {
    const collection = obs().getCollection(ctx.params.id);
    if (!collection) throw new HttpError(404, 'Scene collection not found.');
    return { collection, ...obs().historyState(collection.id) };
  });

  r.add('PUT', '/api/studio/obs/collections/:id', async (ctx) => {
    const body = (await ctx.body()) as Partial<ObsSceneCollection> | null;
    if (!body || typeof body !== 'object') throw new HttpError(400, 'Invalid scene collection payload.');
    try {
      const collection = obs().updateCollection(ctx.params.id, body);
      return { collection, ...obs().historyState(collection.id) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(/not found/i.test(msg) ? 404 : 400, msg);
    }
  });

  route(r, 'DELETE /api/studio/obs/collections/:id', (ctx) => {
    try {
      if (!obs().deleteCollection(ctx.params.id)) throw new HttpError(404, 'Scene collection not found.');
      return { ok: true };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/obs/collections/:id/undo', (ctx) => {
    try {
      const collection = obs().undoCollection(ctx.params.id);
      return { collection, ...obs().historyState(collection.id) };
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/obs/collections/:id/redo', (ctx) => {
    try {
      const collection = obs().redoCollection(ctx.params.id);
      return { collection, ...obs().historyState(collection.id) };
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/obs/collections/import-obs', async (ctx) => {
    const body = await ctx.body();
    try {
      const collection = obs().importCollectionFromObs(body);
      return { collection, ...obs().historyState(collection.id) };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('GET', '/api/studio/obs/collections/:id/export-obs', (ctx) => {
    const col = obs().getCollection(ctx.params.id);
    if (!col) throw new HttpError(404, 'Scene collection not found.');
    const exported = exportObsStudioJson(col);
    const safeName = col.name.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'rubicon-obs-collection';
    ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName + '.json')}`);
    return exported;
  });

  // ---------- Broadcast Profiles ----------

  route(r, 'GET /api/studio/obs/profiles', () => ({
    profiles: obs().listProfilesPublic(),
  }));

  r.add('POST', '/api/studio/obs/profiles', async (ctx) => {
    const body = (await ctx.body()) as (Partial<ObsProfile> & { name?: string }) | null;
    if (!body || typeof body.name !== 'string' || !body.name.trim()) {
      throw new HttpError(400, 'Give the broadcast profile a name.');
    }
    try {
      return { profile: obs().createProfile({ ...body, name: body.name }) };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('PUT', '/api/studio/obs/profiles/:id', async (ctx) => {
    const body = (await ctx.body()) as Partial<ObsProfile> | null;
    if (!body || typeof body !== 'object') throw new HttpError(400, 'Invalid profile payload.');
    if (Array.isArray(body.streamDestinations)) {
      requireLocal(ctx, 'Stream destinations and stream keys can only be edited from the computer running Rubicon.');
    }
    try {
      return { profile: obs().updateProfile(ctx.params.id, body, ctx.local) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(/not found/i.test(msg) ? 404 : 400, msg);
    }
  });

  route(r, 'DELETE /api/studio/obs/profiles/:id', (ctx) => {
    try {
      if (!obs().deleteProfile(ctx.params.id)) throw new HttpError(404, 'Broadcast profile not found.');
      return { ok: true };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  // ---------- On-Demand Hardware Encoder Detection ----------

  r.add('GET', '/api/studio/obs/encoders', async (ctx) => {
    requireLocal(ctx, 'Hardware encoder detection can only run on the computer hosting Rubicon.');
    return obs().probeEncoders();
  });

  // ---------- Live FFmpeg Broadcast / Streaming / Recording Pipeline ----------

  r.add('POST', '/api/studio/obs/broadcast/start', async (ctx) => {
    requireLocal(ctx, 'Live broadcasting and server FFmpeg encoding can only be started from this computer.');
    const body = (await ctx.body().catch(() => null)) as {
      mode?: 'stream' | 'record' | 'both';
      profileId?: string;
      localHls?: boolean;
      inputFormat?: string;
    } | null;
    const mode = body?.mode === 'record' || body?.mode === 'both' ? body.mode : 'stream';
    try {
      const stats = await obs().startBroadcast({
        mode,
        profileId: body?.profileId,
        localHls: body?.localHls,
        inputFormat: body?.inputFormat,
      });
      return { stats };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/obs/broadcast/:sid/chunk', async (ctx) => {
    requireLocal(ctx, 'Broadcast media chunks can only be ingested from this computer.');
    const buf = await readBody(ctx.req, MAX_CHUNK_BYTES);
    try {
      return obs().pushBroadcastChunk(ctx.params.sid, buf);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/obs/broadcast/:sid/stop', async (ctx) => {
    requireLocal(ctx, 'Live broadcasting can only be stopped from this computer.');
    return obs().stopBroadcast(ctx.params.sid);
  });

  r.add('GET', '/api/studio/obs/live/*', (ctx) => {
    const name = ctx.params['*'];
    const full = obs().liveFilePath(name);
    if (!full) throw new HttpError(404, 'Live stream segment not ready yet.');
    sendFile(ctx.req, ctx.res, full, { type: mimeForFile(name), cache: 'no-store' });
    return null;
  });

  // ---------- Recordings & Replay Buffer Vault ----------

  route(r, 'GET /api/studio/obs/recordings', () => ({
    recordings: obs().listRecordings(),
  }));

  r.add('POST', '/api/studio/obs/recordings/upload', async (ctx) => {
    const buf = await readBody(ctx.req, MAX_UPLOAD_BYTES);
    if (!buf.length) throw new HttpError(400, 'Empty recording upload.');
    const name = ctx.query.get('name') || undefined;
    const ext = ctx.query.get('ext') || 'webm';
    const kind = ctx.query.get('kind') === 'replay' ? 'replay' : 'recording';
    const autoRemux = ctx.query.get('remux') === '1' && ctx.local;
    try {
      const recording = await obs().saveRecordingBuffer(buf, { name, ext, kind, autoRemux });
      return { ok: true, recording };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('POST', '/api/studio/obs/recordings/:id/remux', async (ctx) => {
    requireLocal(ctx, 'Remuxing recordings with FFmpeg is only allowed from this computer.');
    const body = (await ctx.body()) as { format?: string } | null;
    const fmt = String(body?.format || 'mp4').toLowerCase() as ObsRecordFormat;
    if (!(OBS_RECORD_FORMATS as readonly string[]).includes(fmt)) {
      throw new HttpError(400, 'Target format must be mp4, mkv, webm, or gif.');
    }
    try {
      const recording = await obs().remuxRecording(ctx.params.id, fmt);
      return { ok: true, recording };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(/not found/i.test(msg) ? 404 : 400, msg);
    }
  });

  r.add('GET', '/api/studio/obs/recordings/:id/file', (ctx) => {
    const found = obs().getRecording(ctx.params.id);
    if (!found) throw new HttpError(404, 'Recording not found.');
    if (ctx.query.get('download') === '1') {
      ctx.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(found.meta.filename)}`);
    }
    sendFile(ctx.req, ctx.res, found.filePath, { type: mimeForFile(found.meta.filename), cache: 'private, no-cache' });
    return null;
  });

  r.add('GET', '/api/studio/obs/recordings/:id/thumb', (ctx) => {
    const found = obs().getRecording(ctx.params.id);
    if (!found || !found.thumbPath) throw new HttpError(404, 'Recording thumbnail not found.');
    sendFile(ctx.req, ctx.res, found.thumbPath, { type: 'image/jpeg', cache: 'private, max-age=3600' });
    return null;
  });

  route(r, 'DELETE /api/studio/obs/recordings/:id', (ctx) => {
    if (!obs().deleteRecording(ctx.params.id)) throw new HttpError(404, 'Recording not found.');
    return { ok: true };
  });

  // ---------- Studio Assets (Overlays, Images, Clips, SFX) ----------

  route(r, 'GET /api/studio/obs/assets', () => ({
    assets: obs().listAssets(),
  }));

  r.add('POST', '/api/studio/obs/assets/upload', async (ctx) => {
    const name = ctx.query.get('name') || 'overlay.png';
    const buf = await readBody(ctx.req, MAX_UPLOAD_BYTES);
    try {
      const asset = obs().saveAsset(name, buf);
      return { ok: true, asset };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('GET', '/api/studio/obs/assets/:name', (ctx) => {
    const full = obs().assetPath(ctx.params.name);
    if (!full) throw new HttpError(404, 'OBS asset not found.');
    sendFile(ctx.req, ctx.res, full, { type: mimeForFile(ctx.params.name), cache: 'private, max-age=3600' });
    return null;
  });

  r.add('DELETE', '/api/studio/obs/assets/:name', (ctx) => {
    if (!obs().deleteAsset(ctx.params.name)) throw new HttpError(404, 'OBS asset not found.');
    return { ok: true };
  });

  // ---------- Live SSE Events (Multi-Tab + Stream Deck Remote Sync) ----------

  r.add('GET', '/api/studio/obs/events', (ctx) => {
    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    ctx.keepOpen();
    ctx.res.write(': connected\n\n');
    const unsub = obs().subscribe((ev) => {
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
