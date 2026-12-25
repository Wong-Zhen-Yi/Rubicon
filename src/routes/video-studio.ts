// HTTP routes for Rubicon's embedded Video Studio (OpenCutStudio).
// Host-only for process start/stop/import; library item lookup respects Rubicon's locked folders.
import { HttpError, type Router } from '../http.ts';
import { VideoStudioManager } from '../studio-video.ts';
import { requireLocal, route, type Deps } from './helpers.ts';

export function registerVideoStudioRoutes(r: Router, d: Deps) {
  let manager: VideoStudioManager | null = null;
  const video = () => {
    if (!manager) {
      manager = new VideoStudioManager(
        d.store.dataDir,
        () => d.store.config.ffmpegPath,
        () => d.store.config.ffprobePath,
      );
    }
    return manager;
  };

  route(r, 'GET /api/studio/video/status', (ctx) => video().status(ctx.local));

  r.add('POST', '/api/studio/video/start', async (ctx) => {
    requireLocal(ctx, 'Video Studio can only be started from the computer running Rubicon.');
    return video().start(true);
  });

  r.add('POST', '/api/studio/video/stop', async (ctx) => {
    requireLocal(ctx, 'Video Studio can only be stopped from the computer running Rubicon.');
    await video().stop();
    return video().status(true);
  });

  r.add('POST', '/api/studio/video/import-item', async (ctx) => {
    requireLocal(ctx, 'Sending library videos to Video Studio is only allowed from this computer.');
    const body = (await ctx.body()) as { itemId?: number } | null;
    const itemId = Number(body?.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) throw new HttpError(400, 'Invalid itemId.');
    // Catalog enforces locked folders automatically!
    const item = d.catalog.findItem(itemId);
    if (!item) throw new HttpError(404, 'Video item not found.');
    try {
      const result = await video().importLocalFile(item.path);
      return { ok: true, itemId: item.id, result };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });
}
