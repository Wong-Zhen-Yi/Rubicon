import { HttpError, readBody, type Router } from '../http.ts';
import { lockOwner, unlockToken } from '../lock.ts';
import { MAX_ANIMATED_THUMB_BYTES, MAX_THUMB_BYTES } from '../media/models.ts';
import { intParam, route, type Deps } from './helpers.ts';

export function registerPlaybackRoutes(r: Router, d: Deps) {
  const { catalog, media } = d;

  // ---- Media delivery ---------------------------------------------------------------------
  route(r, 'POST /api/items/:id/play', async (ctx, body) =>
    media.createPlaySession(
      media.item(intParam(ctx, 'id')),
      await body(),
      ctx.local ? null : (ctx.token ?? null),
      { lockOwner: lockOwner(ctx), unlockToken: unlockToken(ctx.req) },
    ),
  );
  route(r, 'GET /api/play/:sid/status', (ctx) => media.playStatus(ctx.params.sid, ctx.req));
  r.get('/api/play/:sid/:file', (ctx) => media.playFile(ctx.req, ctx.res, ctx.params.sid, ctx.params.file));
  route(r, 'DELETE /api/play/:sid', async (ctx) => {
    await media.stopSession(ctx.params.sid);
    return { ok: true };
  });
  r.get('/api/items/:id/direct', (ctx) => media.direct(ctx.req, ctx.res, media.item(intParam(ctx, 'id'))));
  route(r, 'GET /api/items/:id/plan', (ctx) =>
    media.plan(
      media.item(intParam(ctx, 'id')),
      ctx.query,
      ctx.local ? null : (ctx.token ?? null),
      { lockOwner: lockOwner(ctx), unlockToken: unlockToken(ctx.req) },
    ),
  );
  r.get('/api/items/:id/transcode', (ctx) => media.transcode(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), ctx.query));
  r.get('/api/hls/:sid/:file', (ctx) => media.hlsFile(ctx.req, ctx.res, ctx.params.sid, ctx.params.file));
  route(r, 'DELETE /api/hls/:sid', async (ctx) => {
    await media.stopHls(ctx.params.sid);
    return { ok: true };
  });
  r.get('/api/items/:id/subtitles/:key', (ctx) => {
    const key = ctx.params.key.replace(/\.vtt$/, '');
    if (key !== 'auto' && !/^[sx]\d+$/.test(key)) throw new HttpError(400, 'Invalid subtitle key.');
    return media.subtitle(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), key);
  });
  r.get('/api/items/:id/frames/:slot', (ctx) => media.frame(ctx.req, ctx.res, intParam(ctx, 'id'), Number(ctx.params.slot)));
  r.get('/api/items/:id/chapters', (ctx) => media.chapters(intParam(ctx, 'id')));
  r.get('/api/items/:id/image', (ctx) => media.itemImage(ctx.req, ctx.res, media.imageSource(intParam(ctx, 'id')), ctx.query.get('animated') === '1'));
  r.get('/api/series/:id/image', (ctx) => media.seriesImage(ctx.req, ctx.res, intParam(ctx, 'id'), ctx.query.get('animated') === '1'));
  r.get('/api/photos/:id/thumb', (ctx) => {
    const size = ctx.query.get('size') ?? 's';
    if (size !== 's' && size !== 'm') throw new HttpError(400, 'Thumbnail size must be s or m.');
    return media.photoThumb(ctx.req, ctx.res, intParam(ctx, 'id'), size, ctx.query.has('v'));
  });
  r.get('/api/photos/:id/full', (ctx) => media.photoFull(ctx.req, ctx.res, intParam(ctx, 'id'), ctx.query.get('download') === '1'));
  r.get('/api/models/:id/thumb', (ctx) => media.models.thumb(ctx.req, ctx.res, media.model(intParam(ctx, 'id')), ctx.query.has('v'), ctx.query.get('animated') === '1'));
  // A browser that drew a model sends its picture or turntable frames, so every device gets the thumbnail.
  r.put('/api/models/:id/thumb', async (ctx) => {
    const model = media.model(intParam(ctx, 'id'));
    const type = (ctx.req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type === 'image/jpeg') {
      await media.models.saveThumb(model, await readBody(ctx.req, MAX_THUMB_BYTES + 1));
    } else if (type === 'image/gif') {
      await media.models.saveGifThumb(model, await readBody(ctx.req, MAX_ANIMATED_THUMB_BYTES + 1));
    } else if (type === 'video/x-motion-jpeg') {
      await media.models.saveTurntable(model, await readBody(ctx.req, MAX_ANIMATED_THUMB_BYTES + 1));
    } else {
      throw new HttpError(415, 'Send the thumbnail as image/jpeg, image/gif, or video/x-motion-jpeg.');
    }
    catalog.clearModelThumbFailure(model.id);
    return { ok: true };
  });
  // Remember models that permanently fail to render (empty/corrupt/unviewable) so folder covers skip them on reload.
  r.post('/api/models/:id/thumb-failed', (ctx) => {
    const model = media.model(intParam(ctx, 'id'));
    if (!media.models.hasThumb(model)) catalog.recordModelThumbFailure(model.id, model.mtime);
    return { ok: true };
  });
  r.get('/api/models/:id/files/*', (ctx) => media.models.file(ctx.req, ctx.res, media.model(intParam(ctx, 'id')), ctx.params['*']));
  r.get('/api/models/:id/view.glb', (ctx) => media.models.view(ctx.req, ctx.res, media.model(intParam(ctx, 'id')), {
    light: ctx.query.get('light') === '1', quick: ctx.query.get('quick') === '1', compact: ctx.query.get('compact') === '1',
  }));
  r.get('/api/models/:id/download', (ctx) => media.models.download(ctx.req, ctx.res, media.model(intParam(ctx, 'id'))));
}
