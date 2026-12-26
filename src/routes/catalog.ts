import type { WatchEvents } from '../events.ts';
import { HttpError, type Ctx, type Router } from '../http.ts';
import { libraryFor, requireManager } from './access.ts';
import { intParam, pageParams, route, scanStatusFor, validateLibrary, type Deps } from './helpers.ts';

/** The order 3D models were asked for: `sort` is name, changed or size; `order` is asc or desc. */
const modelSort = (ctx: Ctx) => ({ sort: ctx.query.get('sort'), order: ctx.query.get('order') });

export function registerCatalogRoutes(r: Router, d: Deps, events: WatchEvents, addJobs: (ctx: Ctx) => void) {
  const { catalog, scanner, media, locks } = d;

  // ---- Browsing ---------------------------------------------------------------------------
  route(r, 'GET /api/libraries', (ctx) => catalog.listLibraries().map((l) => libraryFor(ctx,
    locks.libraryLockIds(l.id, l.paths).length ? { ...l, locked: true } : l,
  )));

  route(r, 'GET /api/libraries/:id', (ctx) => {
    const out = catalog.browseLibrary(ctx.user!.id, intParam(ctx, 'id'), ctx.query.get('sort'), ctx.query.get('order'));
    if (!out) throw new HttpError(404, 'Library not found.');
    return { ...out, library: libraryFor(ctx, out.library) };
  });

  route(r, 'GET /api/libraries/:id/photos', (ctx) => {
    const library = catalog.getLibrary(intParam(ctx, 'id'));
    if (!library || library.type !== 'photos') throw new HttpError(404, 'Photos library not found.');
    const { offset, limit } = pageParams(ctx);
    return { library: libraryFor(ctx, library), ...catalog.photoPage({ libraryId: library.id }, offset, limit) };
  });

  route(r, 'GET /api/albums/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    const album = catalog.album(id);
    if (!album) throw new HttpError(404, 'That album is no longer in the library.');
    const { offset, limit } = pageParams(ctx);
    if (catalog.albumKind(id) === 'models') return { album, ...catalog.modelPage({ albumId: album.id }, offset, limit, modelSort(ctx)) };
    return { album, ...catalog.photoPage({ albumId: album.id }, offset, limit) };
  });

  const requireModelAlbum = (id: number) => {
    const album = catalog.album(id);
    if (!album || catalog.albumKind(id) !== 'models') throw new HttpError(404, 'That 3D model folder is no longer in the library.');
    return album;
  };

  route(r, 'PUT /api/albums/:id/cover', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    requireModelAlbum(id);
    const { modelId } = await body();
    if (modelId !== null && (!Number.isInteger(modelId) || modelId <= 0)) throw new HttpError(400, 'Invalid model ID.');
    if (!catalog.setAlbumCover(id, modelId)) throw new HttpError(400, 'That model does not belong to this folder.');
    return { ok: true };
  });

  route(r, 'PUT /api/albums/:id/pin', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    requireModelAlbum(id);
    catalog.setAlbumPinned(id, (await body()).pinned);
    return { ok: true };
  });

  route(r, 'PUT /api/albums/:id/tags', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    requireModelAlbum(id);
    return { tags: catalog.setAlbumTags(id, (await body()).tags) };
  });

  route(r, 'PUT /api/albums/:id/hidden', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    requireModelAlbum(id);
    catalog.setAlbumHidden(id, (await body()).hidden);
    return { ok: true };
  });

  route(r, 'GET /api/libraries/:id/models', (ctx) => {
    const library = catalog.getLibrary(intParam(ctx, 'id'));
    if (!library || library.type !== 'models') throw new HttpError(404, '3D models library not found.');
    const { offset, limit } = pageParams(ctx);
    return { library: libraryFor(ctx, library), ...catalog.modelPage({ libraryId: library.id }, offset, limit, modelSort(ctx)) };
  });

  route(r, 'GET /api/models/:id', async (ctx) => {
    const scope = ctx.query.get('in') === 'all' ? 'all' : 'album';
    const found = catalog.modelDetail(intParam(ctx, 'id'), scope, modelSort(ctx));
    if (!found) throw new HttpError(404, 'That model is no longer in the library.');
    const model = media.model(found.id);
    const out = {
      ...found,
      canView: await media.models.canView(model),
      hasThumb: media.models.hasThumb(model),
    };
    // Paired phones see the file name; the folder path stays on this computer.
    if (!ctx.local) {
      const { path: _path, ...rest } = out;
      return rest;
    }
    return out;
  });

  route(r, 'GET /api/photos/:id', (ctx) => {
    const scope = ctx.query.get('in') === 'all' ? 'all' : 'album';
    const out = catalog.photoDetail(intParam(ctx, 'id'), scope);
    if (!out) throw new HttpError(404, 'That photo is no longer in the library.');
    // Paired phones see the file name; the folder path stays on this computer.
    if (!ctx.local) {
      const { path: _path, ...rest } = out;
      return rest;
    }
    return out;
  });

  route(r, 'GET /api/series/:id', (ctx) => {
    const out = catalog.getSeriesDetail(ctx.user!.id, intParam(ctx, 'id'));
    if (!out) throw new HttpError(404, 'Series not found.');
    return out;
  });

  route(r, 'GET /api/items/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    const out = catalog.getItemDetail(ctx.user!.id, id);
    if (!out) throw new HttpError(404, 'That item is no longer in the library.');
    const autoCaptions = out.kind === 'movie' ? media.captions.addTrack(media.item(id), out.media) : undefined;
    // Paired phones only need the file name; the server folder path stays on this computer.
    if (!ctx.local) {
      const { path: _path, ...rest } = out;
      return { ...rest, autoCaptions };
    }
    return { ...out, autoCaptions };
  });

  route(r, 'GET /api/home', (ctx) => {
    const home = catalog.getHome(ctx.user!.id);
    return { ...home, recent: home.recent.map((r) => ({ ...r, library: libraryFor(ctx, r.library) })) };
  });

  route(r, 'GET /api/search', (ctx) => catalog.search(ctx.user!.id, ctx.query.get('q') ?? ''));

  r.get('/api/surprise', (ctx) => catalog.surprise(ctx.user!.id));
  r.get('/api/saved', (ctx) => {
    const keys = (ctx.query.get('keys') ?? '').split(',');
    if (keys.length > 100 || keys.some((key) => !/^[si]\d{1,12}$/.test(key))) throw new HttpError(400, 'Invalid selection.');
    return catalog.savedTitles(ctx.user!.id, keys);
  });

  // ---- Watch state ------------------------------------------------------------------------
  route(r, 'POST /api/items/:id/progress', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    const { position = 0, duration } = await body();
    const out = catalog.recordProgress(ctx.user!.id, id, position, duration);
    if (!out) throw new HttpError(404, 'That item is no longer in the library.');
    return out;
  });

  route(r, 'POST /api/items/:id/watched', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    const out = catalog.setItemWatched(ctx.user!.id, id, (await body()).watched);
    if (!out) throw new HttpError(404, 'That item is no longer in the library.');
    return out;
  });

  route(r, 'POST /api/series/:id/watched', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    const { watched, season } = await body();
    return catalog.setSeriesWatched(ctx.user!.id, id, watched, season);
  });

  /**
   * Watch-state changes as they happen, as server-sent events (src/contracts/events.ts). Pages on this computer
   * get its build jobs on the same stream: a browser allows six connections in all, and streams keep theirs.
   */
  r.get('/api/events', (ctx) => {
    const last = ctx.req.headers['last-event-id'] ?? ctx.query.get('since');
    const since = typeof last === 'string' && /^\d{1,12}$/.test(last) ? Number(last) : null;
    const missed = since === null ? [] : catalog.watchStateSince(ctx.user!.id, since);
    events.open(ctx, catalog.watchCursor(ctx.user!.id), missed, ctx.local ? addJobs : undefined);
  });

  // ---- Library administration & scans -----------------------------------------------------
  r.post('/api/libraries', async (ctx) => {
    requireManager(ctx);
    const { name, type, paths, wholeComputer } = await validateLibrary(await ctx.body(), [], locks);
    const lib = catalog.createLibrary(name, type, paths, wholeComputer);
    scanner.enqueue([lib.id]);
    return lib;
  });

  r.put('/api/libraries/:id', async (ctx) => {
    requireManager(ctx);
    const id = intParam(ctx, 'id');
    const lib = catalog.getLibrary(id);
    if (!lib) throw new HttpError(404, 'Library not found.');
    const saved = catalog.libraryPaths(id);
    const { name, paths, wholeComputer } = await validateLibrary({ ...(await ctx.body()), type: lib.type }, saved, locks);
    // Keep the locked folders this device can't see: it couldn't have meant to remove them.
    const locked = saved.filter((p) => locks.hidden(p) && !paths.includes(p));
    const out = catalog.updateLibrary(id, name, [...paths, ...locked], wholeComputer);
    if (!out) throw new HttpError(404, 'Library not found.');
    scanner.enqueue([id]);
    return out;
  });

  route(r, 'PUT /api/libraries/:id/hidden', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    if (!catalog.getLibrary(id)) throw new HttpError(404, 'Library not found.');
    catalog.setLibraryHidden(id, (await body()).hidden);
    return { ok: true };
  });

  r.delete('/api/libraries/:id', (ctx) => {
    requireManager(ctx);
    const id = intParam(ctx, 'id');
    if (!catalog.getLibrary(id)) throw new HttpError(404, 'Library not found.');
    if (scanner.status.running && scanner.status.libraryId === id) {
      throw new HttpError(409, 'This library is being scanned. Delete it when the scan finishes.');
    }
    catalog.deleteLibrary(id);
    locks.removeLibrary(id);
    return { ok: true };
  });

  route(r, 'POST /api/libraries/:id/scan', async (ctx) => {
    const id = intParam(ctx, 'id');
    if (!catalog.getLibrary(id)) throw new HttpError(404, 'Library not found.');
    const body = await ctx.body();
    if (body?.confirmEmpty) requireManager(ctx); // Forgets everything in a folder that turned up empty.
    scanner.enqueue([id], { confirmEmpty: Boolean(body?.confirmEmpty) });
    return scanStatusFor(d, ctx);
  });

  route(r, 'POST /api/scan', (ctx) => {
    scanner.enqueueAll();
    return scanStatusFor(d, ctx);
  });

  route(r, 'GET /api/scan', (ctx) => scanStatusFor(d, ctx));
}
