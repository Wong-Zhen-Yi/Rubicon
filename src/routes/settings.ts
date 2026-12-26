import { HW_ACCELS, type Config } from '../config.ts';
import type { ResponseOf } from '../contracts/index.ts';
import { HttpError, type Ctx, type Router } from '../http.ts';
import { checkFolder, listFolder, resolveRealPath, searchFolder, storageKey, storagePath, systemLocations } from '../storage.ts';
import { isLocalModelUrl, listLocalModels } from '../translate.ts';
import { installedCommit } from '../update.ts';
import { requireManager } from './access.ts';
import { intParam, requireLocal, route, type Deps } from './helpers.ts';

/** Settings naming programs or local endpoints the server runs. Only the computer running it may change them (see PUT /api/settings). */
const LOCAL_ONLY_SETTINGS: (keyof Config)[] = [
  'ffmpegPath', 'ffprobePath', 'ollamaUrl', 'translateModel', 'whisperPath', 'captionModelPath', 'blenderPath',
];

/** View choices the web app remembers for the household: `sort.<library id>` and `libraryView`. */
const PREF_KEY = /^(sort\.\d{1,9}|libraryView)$/;
const MAX_PREF_BYTES = 512;

export function registerSettingsRoutes(r: Router, d: Deps) {
  const { catalog, auth, store, scanner, media, locks } = d;

  const translator = () => {
    if (!d.translator) throw new HttpError(503, 'Restart Rubicon to finish updating, then translate titles.');
    return d.translator;
  };
  r.get('/api/translate', () => translator().currentStatus());
  r.post('/api/translate', (ctx) => {
    requireManager(ctx);
    translator().schedule();
    return translator().currentStatus();
  });
  route(r, 'GET /api/translate/models', async (ctx) => {
    const requested = ctx.query.get('url');
    const url = ctx.local && requested ? requested : store.config.ollamaUrl;
    if (!isLocalModelUrl(url)) throw new HttpError(400, 'The local model address must be on this computer, such as http://127.0.0.1:18434/v1.');
    return { models: await listLocalModels(url) };
  });

  // ---- View choices and activity ----------------------------------------------------------
  r.get('/api/activity', (ctx) => {
    const s = scanner.status;
    const hideLib = s.libraryId != null && !catalog.getLibrary(s.libraryId);
    const scan = hideLib
      ? { running: s.running, waitingForIdle: false, found: 0, processed: 0, errors: 0 }
      : { running: s.running, waitingForIdle: Boolean(s.waitingForIdle), found: s.found, processed: s.processed, errors: s.errors.length };
    const translation = d.translator?.status;
    return {
      ...media.activity(auth), paused: scanner.paused, canManage: ctx.local,
      scan,
      idleReason: d.idleMonitor?.lastSnapshot?.reason ?? null,
      translation: translation && { running: translation.running, done: translation.done, total: translation.total, failed: !!translation.error },
    };
  });
  r.post('/api/activity', async (ctx) => {
    requireLocal(ctx, 'Manage background work on the server computer.');
    const { action } = await ctx.body();
    if (action === 'retry') {
      if (scanner.paused) throw new HttpError(409, 'Resume background work first.');
      catalog.clearAllModelThumbFailures();
      media.modelThumbs.retryStalled();
      scanner.enqueueAll();
      media.captions.schedule();
      media.modelThumbs.schedule();
      d.translator?.schedule();
    } else {
      if (action !== 'pause' && action !== 'resume') throw new HttpError(400, 'Unknown activity action.');
      const paused = action === 'pause';
      scanner.setPaused(paused);
      media.pauseBackground(paused);
      if (d.translator) {
        d.translator.paused = paused;
        if (!paused) d.translator.schedule();
      }
    }
    return { ok: true };
  });

  r.get('/api/prefs', () => {
    const all = catalog.prefs();
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(all)) {
      const m = /^sort\.(\d+)$/.exec(k);
      if (m && locks.hiddenLibrary(Number(m[1]))) continue;
      out[k] = v;
    }
    return out;
  });
  r.put('/api/prefs/:key', async (ctx) => {
    const key = ctx.params.key;
    if (!PREF_KEY.test(key)) throw new HttpError(400, 'Unknown preference.');
    const body = await ctx.body();
    const value = JSON.stringify(body.value ?? null);
    if (value.length > MAX_PREF_BYTES) throw new HttpError(400, 'Preference is too large.');
    catalog.setPref(key, value);
    return { ok: true };
  });

  route(r, 'GET /api/upscale', async () => {
    const u = await media.readyUpscaleStatus();
    return {
      enabled: store.config.upscale,
      available: u.available,
      reason: u.reason,
      shaders: u.shaders,
      preset: store.config.upscalePreset,
      target: store.config.upscaleTarget,
    };
  });

  function captionSetupFor(ctx: Ctx) {
    const status = media.captionSetup.status();
    return ctx.local ? status : { ...status, whisperPath: '', captionModelPath: '' };
  }

  route(r, 'GET /api/captions/setup', (ctx) => captionSetupFor(ctx));

  route(r, 'POST /api/captions/setup', (ctx) => {
    requireLocal(ctx, 'Automatic captions can only be set up on the computer running Rubicon.');
    media.captionSetup.start();
    return captionSetupFor(ctx);
  });

  route(r, 'GET /api/settings', async (ctx) => {
    requireManager(ctx);
    const upscale = await media.readyUpscaleStatus();
    return {
      config: store.config,
      configFile: store.file,
      dataDir: store.dataDir,
      platform: process.platform,
      node: process.version,
      ffmpegResolved: { ffmpeg: d.ff.ffmpeg, ffprobe: d.ff.ffprobe },
      versions: await d.ff.version(),
      activeTranscodes: media.transcodes.size,
      hwAccelOptions: HW_ACCELS,
      hwAccelActive: (await d.ff.pickEncoder()).id,
      upscale: { available: upscale.available, reason: upscale.reason, shaders: upscale.shaders },
      canChangePrograms: ctx.local,
      commit: d.updater?.()?.runningCommit ?? (await installedCommit()) ?? null,
      autoUpdate: !!d.updater?.() && store.config.autoUpdate,
    };
  });

  route(r, 'PUT /api/settings', async (ctx) => {
    requireManager(ctx);
    const body = await ctx.body();
    const allowed: (keyof Config)[] = [
      'ffmpegPath', 'ffprobePath', 'hwAccel', 'vaapiDevice', 'maxTranscodes', 'maxHlsCacheBytes',
      'scanIntervalMinutes', 'scanOnlyWhenIdle', 'scanIdleMinutes',
      'translateTitles', 'ollamaUrl', 'translateModel', 'upscale', 'upscalePreset', 'upscaleTarget',
      'autoCaptions', 'whisperPath', 'captionModelPath', 'organizeShows', 'blenderPath',
    ];
    const patch: Partial<Config> = {};
    for (const k of allowed) if (k in body) (patch as any)[k] = body[k];
    // A paired device that could pick the ffmpeg program could run anything on this computer, and its cookie
    // travels over plain HTTP unless there's an HTTPS proxy in front.
    if (!ctx.local && LOCAL_ONLY_SETTINGS.some((k) => k in patch && patch[k] !== store.config[k])) {
      throw new HttpError(403, 'Program paths and local model settings can only be changed on the computer running Rubicon.', 'HOST_ONLY');
    }
    if ('ollamaUrl' in patch && !isLocalModelUrl(String(patch.ollamaUrl))) {
      throw new HttpError(400, 'The local model address must be on this computer, such as http://127.0.0.1:18434/v1.');
    }
    const cfg = store.update(patch);
    d.onConfigChange(cfg);
    return { config: cfg };
  });

  const updateStatus = (): ResponseOf<'GET /api/updates'> => {
    const updater = d.updater?.();
    return {
      available: !!updater,
      automatic: store.config.autoUpdate,
      commit: updater?.runningCommit ?? null,
      ...(updater?.status() ?? { target: null, phase: 'ready', checkedAt: null }),
    };
  };
  route(r, 'GET /api/updates', updateStatus);
  route(r, 'PUT /api/updates', async (ctx, body) => {
    requireManager(ctx);
    const updater = d.updater?.();
    if (!updater) throw new HttpError(409, 'Updates are unavailable for this server launch.');
    const { automatic } = await body();
    store.update({ autoUpdate: automatic });
    updater.preferenceChanged();
    return updateStatus();
  });
  route(r, 'POST /api/updates/check', (ctx) => {
    requireManager(ctx);
    const updater = d.updater?.();
    if (!updater) throw new HttpError(409, 'Updates are unavailable for this server launch.');
    updater.checkNow();
    return updateStatus();
  });

  let loadingLocations: ReturnType<typeof systemLocations> | undefined;
  const roots = () => loadingLocations ??= systemLocations().finally(() => { loadingLocations = undefined; });

  // Locked folders are left out of the folder browser too, and can't be opened, mounted or searched.
  const isEntryVisible = async (entry: { path: string }) => {
    if (locks.hidden(entry.path)) return false;
    const real = await resolveRealPath(entry.path);
    return real === entry.path || !locks.hidden(real);
  };
  const filterVisible = async <T extends { path: string }>(entries: T[]): Promise<T[]> => {
    if (!locks?.any) return entries;
    const keep = await Promise.all(entries.map(isEntryVisible));
    return entries.filter((_, i) => keep[i]);
  };
  const cannotOpen = () => new HttpError(400, 'Rubicon cannot open that folder. Check that it is connected and accessible to the server.');

  route(r, 'GET /api/fs', async (ctx) => {
    requireManager(ctx);
    const folder = ctx.query.get('path') || (process.platform === 'win32' ? '' : '/');
    if (!folder) return { path: '', parent: null, dirs: await filterVisible(await roots()) };
    const abs = storagePath(folder);
    const real = await resolveRealPath(abs);
    if (locks.hidden(abs) || (real !== abs && locks.hidden(real))) throw cannotOpen();
    const out = await listFolder(abs, ctx.query.get('files') === '1');
    return {
      ...out,
      dirs: await filterVisible(out.dirs),
      ...(out.files ? { files: await filterVisible(out.files) } : {}),
    };
  });

  route(r, 'GET /api/fs/locations', async (ctx) => {
    requireManager(ctx);
    return {
      platform: process.platform,
      roots: await filterVisible(await roots()),
      mounts: await filterVisible(catalog.listMounts()),
    };
  });
  route(r, 'GET /api/fs/mounts', (ctx) => {
    requireManager(ctx);
    return filterVisible(catalog.listMounts());
  });
  route(r, 'POST /api/fs/mounts', async (ctx, body) => {
    requireManager(ctx);
    const abs = storagePath((await body()).path);
    const real = await resolveRealPath(abs);
    if (locks.hidden(abs) || (real !== abs && locks.hidden(real))) {
      throw new HttpError(400, 'Folder not found.');
    }
    await checkFolder(abs);
    return catalog.addMount(abs, storageKey(abs));
  });
  route(r, 'DELETE /api/fs/mounts/:id', (ctx) => {
    requireManager(ctx);
    catalog.removeMount(intParam(ctx, 'id'));
    return { ok: true };
  });

  let searches = 0;
  route(r, 'GET /api/fs/search', async (ctx) => {
    requireManager(ctx);
    if (searches >= 2) throw new HttpError(429, 'Other folder searches are running. Try again in a moment.');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    ctx.res.once('close', cancel);
    searches++;
    try {
      const from = ctx.query.get('path') ?? '';
      const abs = storagePath(from);
      const real = await resolveRealPath(abs);
      if (locks.hidden(abs) || (real !== abs && locks.hidden(real))) {
        throw new HttpError(400, 'Rubicon cannot search that folder.');
      }
      const out = await searchFolder(
        abs,
        ctx.query.get('q') ?? '',
        ctx.query.get('kind') ?? 'all',
        controller.signal,
        (dir) => !locks.hidden(dir),
      );
      return { ...out, matches: await filterVisible(out.matches) };
    } finally {
      searches--;
      ctx.res.off('close', cancel);
    }
  });
}
