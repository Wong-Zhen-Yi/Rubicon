import net from 'node:net';
import path from 'node:path';
import type { Auth } from './auth.ts';
import type { Catalog } from './catalog.ts';
import { HW_ACCELS, type Config, type ConfigStore } from './config.ts';
import { checkResponse, ContractError, readRequest, type PairingStatus, type RequestOf, type ResponseOf, type RouteKey } from './contracts/index.ts';
import { now } from './db.ts';
import { WatchEvents } from './events.ts';
import type { FFmpeg } from './ffmpeg.ts';
import { HttpError, parseCookies, type Ctx, type Router } from './http.ts';
import type { MediaService } from './media.ts';
import { isLoopbackHost, isPairingAddress, networkAddresses } from './network.ts';
import { formatCode, type Pairing, type PairingCode } from './pairing.ts';
import { qrRows, qrSvg } from './qr.ts';
import type { Scanner } from './scanner.ts';
import { checkFolder, listFolder, searchFolder, storageKey, storagePath, systemLocations } from './storage.ts';
import { isLocalOllama, listLocalModels, type TitleTranslator } from './translate.ts';
import { installedCommit, type Updater } from './update.ts';

export interface Deps {
  catalog: Catalog;
  auth: Auth;
  pairing: Pairing;
  /** The address the server listens on (config, or the override it was started with). */
  host: string;
  store: ConfigStore;
  ff: FFmpeg;
  scanner: Scanner;
  media: MediaService;
  /** Missing only in a server started before titles could be translated, until it restarts. */
  translator?: TitleTranslator;
  updater?: () => Updater | undefined;
  onConfigChange: (cfg: Config) => void;
}

const SESSION_COOKIE = 'rubicon_session';
// Browsers cap cookies at 400 days, so GET /api/me renews it. The server keeps a device until it is removed.
const DEVICE_COOKIE_AGE = 60 * 60 * 24 * 400;

function intParam(ctx: Ctx, key: string): number {
  const n = Number(ctx.params[key]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${key}.`);
  return n;
}

function sessionCookie(ctx: Ctx, token: string, maxAge: number) {
  // Behind an HTTPS reverse proxy, keep the browser from ever sending the cookie over plain HTTP.
  const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** Settings naming programs or local endpoints the server runs. Only the computer running it may change them (see PUT /api/settings). */
const LOCAL_ONLY_SETTINGS: (keyof Config)[] = ['ffmpegPath', 'ffprobePath', 'ollamaUrl', 'translateModel', 'whisperPath', 'captionModelPath'];

/** View choices the web app remembers for the household: `sort.<library id>` and `libraryView`. */
const PREF_KEY = /^(sort\.\d{1,9}|libraryView)$/;
const MAX_PREF_BYTES = 512;

export function registerRoutes(r: Router, d: Deps) {
  const { catalog, auth, pairing, store, scanner, media } = d;

  /** Registers a route listed in src/contracts: `body` reads the request, and the answer is checked before it's sent. */
  function route<K extends RouteKey>(
    key: K,
    handler: (ctx: Ctx, body: () => Promise<RequestOf<K>>) => ResponseOf<K> | Promise<ResponseOf<K>>,
  ) {
    const [method, pattern] = key.split(' ');
    r.add(method, pattern, async (ctx) => {
      const body = async () => {
        const sent = await ctx.body();
        try {
          return readRequest(key, sent);
        } catch (err) {
          throw err instanceof ContractError ? new HttpError(400, err.message) : err;
        }
      };
      return checkResponse(key, await handler(ctx, body));
    });
  }

  const events = new WatchEvents((ctx) => ctx.local
    || auth.devices().some((dev) => dev.id === ctx.device?.id && dev.pairedAt === ctx.device.pairedAt));
  catalog.onWatchChange = (changes, cursor) => events.publish(changes, cursor);

  /** Ends everything an unpaired device still has open. */
  function revoke(token: string) {
    events.closeOwner(token);
    return media.revokeOwner(token);
  }

  // ---- Access: this computer is trusted; other devices pair by scanning a QR code ---------
  // canPair lets the splash skip POST /api/pair when no QR address exists (avoids a console 409).
  route('GET /api/me', (ctx) => {
    // The app asks on every start: renew the cookie so a paired browser never runs into the 400-day cap.
    const cookie = parseCookies(ctx.req.headers.cookie);
    if (ctx.device && ctx.token && (cookie.rubicon_session ?? cookie.ovs_session) === ctx.token) {
      ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, ctx.token, DEVICE_COOKIE_AGE));
    }
    return {
      local: ctx.local,
      device: ctx.device ? { id: ctx.device.id, name: ctx.device.name } : null,
      ...(ctx.local ? { canPair: pairingOrigins(ctx).length > 0 } : {}),
    };
  });

  /** Only the computer running the server (or its tray app) can let new devices in. */
  function requireLocal(ctx: Ctx, message = 'New devices can only be paired from the computer running Rubicon.') {
    if (!ctx.local) throw new HttpError(403, message, 'HOST_ONLY');
  }

  /** Returns the permanent pairing link and QR code, or replaces it when `{ reset: true }` is sent. */
  route('POST /api/pair', async (ctx, body) => {
    requireLocal(ctx);
    const origins = pairingOrigins(ctx);
    if (!origins.length) {
      if (isLoopbackHost(d.host)) {
        throw new HttpError(409, 'Rubicon only listens on this computer. To pair a device on your network, '
          + 'set "host" to "0.0.0.0" in config.json and restart the server. '
          + 'If your launcher or service sets RUBICON_HOST, set RUBICON_HOST=0.0.0.0 there instead.');
      }
      throw new HttpError(409, 'Rubicon couldn’t find a network address for pairing. '
        + 'Connect this computer to a network the other device can reach, then try again.');
    }
    const { reset } = await body();
    return pairingOut(origins, reset, (url) => ({ svg: qrSvg(url) }));
  });
  route('GET /api/pair/:code', (ctx) => {
    requireLocal(ctx);
    return pairingStatus(pairing.find(ctx.params.code));
  });
  route('DELETE /api/pair/:code', (ctx) => {
    requireLocal(ctx);
    pairing.cancel(ctx.params.code);
    return { ok: true };
  });

  /** Public: a new device sends the code from the QR link (or typed in) and is remembered from then on. */
  route('POST /api/pair/redeem', async (ctx, body) => {
    const { code } = await body();
    const name = pairing.redeem(code, ctx.req.headers['user-agent']);
    if (ctx.device && ctx.token) {
      auth.forget(ctx.token); // Pairing again replaces this browser's old entry.
      await revoke(ctx.token);
    }
    const { token, device } = auth.pairDevice(name);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, token, DEVICE_COOKIE_AGE));
    // Session lives only in the HttpOnly cookie — never echo the token in JSON.
    return { device: { id: device.id, name: device.name } };
  });

  route('GET /api/devices', (ctx) => auth.devices().map((d) => ({ ...d, current: d.id === ctx.device?.id })));
  route('DELETE /api/devices/:id', async (ctx) => {
    const removedToken = auth.removeDevice(intParam(ctx, 'id'));
    if (!removedToken) throw new HttpError(404, 'That device is not paired.');
    await revoke(removedToken);
    return { ok: true };
  });
  /** Unpairs the browser making the request. */
  route('POST /api/devices/forget', async (ctx) => {
    if (ctx.device && ctx.token) {
      auth.forget(ctx.token);
      await revoke(ctx.token);
    }
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, '', 0));
    return { ok: true };
  });

  // The Windows tray app authenticates with a per-run control token (checked in server.ts).
  route('POST /api/control/pair', async (ctx, body) => {
    const { reset } = await body();
    return pairingOut(pairingOrigins(ctx), reset, (url) => ({ rows: qrRows(url) }));
  });
  route('GET /api/control/pair/:code', (ctx) => pairingStatus(pairing.find(ctx.params.code)));
  route('DELETE /api/control/pair/:code', (ctx) => {
    pairing.cancel(ctx.params.code);
    return { ok: true };
  });

  function pairingOut<Qr>(origins: { origin: string; label: string }[], reset: boolean, qr: (url: string) => Qr) {
    const entry = reset ? pairing.rotate() : pairing.current();
    return {
      code: formatCode(entry.code),
      permanent: true as const,
      expiresIn: null,
      pairedAt: entry.pairedAt,
      device: entry.device,
      links: origins.map(({ origin, label }) => {
        const url = `${origin}/#/pair/${entry.code}`;
        return { label, url, ...qr(url) };
      }),
    };
  }

  function pairingStatus(entry: PairingCode | null): PairingStatus {
    if (!entry) return { status: 'expired' };
    if (entry.pairedAt !== null) return { status: 'paired', device: entry.device, pairedAt: entry.pairedAt };
    return { status: 'waiting' };
  }

  /** Prefer Tailscale for pairing, followed by the current address and other private/VPN addresses. */
  function pairingOrigins(ctx: Ctx): { origin: string; label: string }[] {
    const out: { origin: string; label: string }[] = [];
    const add = (origin: string, label: string) => {
      if (!out.some((o) => o.origin === origin)) out.push({ origin, label });
    };
    const port = ctx.req.socket.localPort;
    const bind = d.host;
    const allInterfaces = bind === '0.0.0.0' || bind === '::';
    // Never put a public IP on a permanent pairing QR/link.
    const addresses = isLoopbackHost(bind) ? [] : networkAddresses().filter((a) => isPairingAddress(a.address));
    const tailscale = addresses.find((a) => a.tailscale && (allInterfaces || a.address === bind));
    if (tailscale) add(`http://${tailscale.address}:${port}`, tailscale.label);

    const host = ctx.req.headers.host ?? '';
    const hostName = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (host && !isLoopbackHost(hostName)) {
      // IPv4/IPv6 Host: only private/CGNAT. Hostnames (MagicDNS, LAN DNS) stay allowed.
      if (net.isIP(hostName) === 0 || isPairingAddress(hostName)) {
        const proto = ctx.req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
        add(`${proto}://${host}`, 'The address you’re using now');
      }
    }
    if (allInterfaces) {
      for (const a of addresses) add(`http://${a.address}:${port}`, a.label);
    } else if (!isLoopbackHost(bind) && (net.isIP(bind) === 0 || isPairingAddress(bind))) {
      add(`http://${bind}:${port}`, 'This server');
    }
    return out;
  }

  // ---- Browsing ---------------------------------------------------------------------------
  route('GET /api/libraries', () => catalog.listLibraries());

  route('GET /api/libraries/:id', (ctx) => {
    const out = catalog.browseLibrary(ctx.user!.id, intParam(ctx, 'id'), ctx.query.get('sort'), ctx.query.get('order'));
    if (!out) throw new HttpError(404, 'Library not found.');
    return out;
  });

  route('GET /api/series/:id', (ctx) => {
    const out = catalog.getSeriesDetail(ctx.user!.id, intParam(ctx, 'id'));
    if (!out) throw new HttpError(404, 'Series not found.');
    return out;
  });

  route('GET /api/items/:id', (ctx) => {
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

  route('GET /api/home', (ctx) => catalog.getHome(ctx.user!.id));

  route('GET /api/search', (ctx) => catalog.search(ctx.user!.id, ctx.query.get('q') ?? ''));

  // ---- Watch state ------------------------------------------------------------------------
  route('POST /api/items/:id/progress', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    const { position = 0, duration } = await body();
    const out = catalog.recordProgress(ctx.user!.id, id, position, duration);
    if (!out) throw new HttpError(404, 'That item is no longer in the library.');
    return out;
  });

  route('POST /api/items/:id/watched', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    const out = catalog.setItemWatched(ctx.user!.id, id, (await body()).watched);
    if (!out) throw new HttpError(404, 'That item is no longer in the library.');
    return out;
  });

  route('POST /api/series/:id/watched', async (ctx, body) => {
    const id = intParam(ctx, 'id');
    const { watched, season } = await body();
    return catalog.setSeriesWatched(ctx.user!.id, id, watched, season);
  });

  /** Watch-state changes as they happen, as server-sent events (src/contracts/events.ts). */
  r.get('/api/events', (ctx) => {
    const last = ctx.req.headers['last-event-id'] ?? ctx.query.get('since');
    const since = typeof last === 'string' && /^\d{1,12}$/.test(last) ? Number(last) : null;
    events.open(ctx, catalog.watchCursor(ctx.user!.id), since === null ? [] : catalog.watchStateSince(ctx.user!.id, since));
  });

  // ---- Media delivery ---------------------------------------------------------------------
  route('POST /api/items/:id/play', async (ctx, body) =>
    media.createPlaySession(media.item(intParam(ctx, 'id')), await body(), ctx.local ? null : (ctx.token ?? null)),
  );
  route('GET /api/play/:sid/status', (ctx) => media.playStatus(ctx.params.sid));
  r.get('/api/play/:sid/:file', (ctx) => media.playFile(ctx.req, ctx.res, ctx.params.sid, ctx.params.file));
  route('DELETE /api/play/:sid', async (ctx) => {
    await media.stopSession(ctx.params.sid);
    return { ok: true };
  });
  r.get('/api/items/:id/direct', (ctx) => media.direct(ctx.req, ctx.res, media.item(intParam(ctx, 'id'))));
  route('GET /api/items/:id/plan', (ctx) => media.plan(media.item(intParam(ctx, 'id')), ctx.query, ctx.local ? null : (ctx.token ?? null)));
  r.get('/api/items/:id/transcode', (ctx) => media.transcode(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), ctx.query));
  r.get('/api/hls/:sid/:file', (ctx) => media.hlsFile(ctx.req, ctx.res, ctx.params.sid, ctx.params.file));
  route('DELETE /api/hls/:sid', async (ctx) => {
    await media.stopHls(ctx.params.sid);
    return { ok: true };
  });
  r.get('/api/items/:id/subtitles/:key', (ctx) => {
    const key = ctx.params.key.replace(/\.vtt$/, '');
    if (key !== 'auto' && !/^[sx]\d+$/.test(key)) throw new HttpError(400, 'Invalid subtitle key.');
    return media.subtitle(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), key);
  });
  r.get('/api/items/:id/frames/:slot', ctx => media.frame(ctx.req, ctx.res, intParam(ctx, 'id'), Number(ctx.params.slot)));
  r.get('/api/items/:id/chapters', ctx => media.chapters(intParam(ctx, 'id')));
  r.get('/api/items/:id/image', (ctx) => media.itemImage(ctx.req, ctx.res, media.imageSource(intParam(ctx, 'id')), ctx.query.get('animated') === '1'));
  r.get('/api/series/:id/image', (ctx) => media.seriesImage(ctx.req, ctx.res, intParam(ctx, 'id'), ctx.query.get('animated') === '1'));

  // ---- Administration ---------------------------------------------------------------------
  r.post('/api/libraries', async (ctx) => {
    const { name, type, paths } = await validateLibrary(await ctx.body());
    const lib = catalog.createLibrary(name, type, paths);
    scanner.enqueue([lib.id]);
    return lib;
  });

  r.put('/api/libraries/:id', async (ctx) => {
    const id = intParam(ctx, 'id');
    const lib = catalog.getLibrary(id);
    if (!lib) throw new HttpError(404, 'Library not found.');
    const { name, paths } = await validateLibrary({ ...(await ctx.body()), type: lib.type }, lib.paths);
    const out = catalog.updateLibrary(id, name, paths);
    if (!out) throw new HttpError(404, 'Library not found.');
    scanner.enqueue([id]);
    return out;
  });

  r.delete('/api/libraries/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    if (scanner.status.running && scanner.status.libraryId === id) throw new HttpError(409, 'This library is being scanned. Delete it when the scan finishes.');
    catalog.deleteLibrary(id);
    return { ok: true };
  });

  function scanStatusFor(ctx: Ctx) {
    const s = scanner.status;
    const roots = catalog.listRootScans();
    return {
      ...s,
      roots: ctx.local ? roots : roots.map((r) => ({ ...r, root: path.basename(r.root) || 'Folder' })),
    };
  }

  route('POST /api/libraries/:id/scan', async (ctx) => {
    const body = await ctx.body();
    scanner.enqueue([intParam(ctx, 'id')], { confirmEmpty: Boolean(body?.confirmEmpty) });
    return scanStatusFor(ctx);
  });

  route('POST /api/scan', (ctx) => {
    scanner.enqueueAll();
    return scanStatusFor(ctx);
  });

  route('GET /api/scan', (ctx) => scanStatusFor(ctx));

  const translator = () => {
    if (!d.translator) throw new HttpError(503, 'Restart Rubicon to finish updating, then translate titles.');
    return d.translator;
  };
  r.get('/api/translate', () => translator().currentStatus());
  r.post('/api/translate', () => {
    translator().schedule();
    return translator().currentStatus();
  });
  route('GET /api/translate/models', async (ctx) => {
    const requested = ctx.query.get('url');
    const url = ctx.local && requested ? requested : store.config.ollamaUrl;
    if (!isLocalOllama(url)) throw new HttpError(400, 'The local model address must be on this computer, such as http://127.0.0.1:11434/v1.');
    return { models: await listLocalModels(url) };
  });

  // ---- View choices, shared by every device so they survive a closed window or cleared browser data ----
  r.get('/api/activity', ctx => {
    const { running, found, processed, errors } = scanner.status;
    const translation = d.translator?.status;
    return {
      ...media.activity(auth), paused: scanner.paused, canManage: ctx.local,
      scan: { running, found, processed, errors: errors.length },
      translation: translation && { running: translation.running, done: translation.done, total: translation.total, failed: !!translation.error },
    };
  });
  r.post('/api/activity', async ctx => {
    requireLocal(ctx, 'Manage background work on the server computer.');
    const { action } = await ctx.body();
    if (action === 'retry') {
      if (scanner.paused) throw new HttpError(409, 'Resume background work first.');
      scanner.enqueueAll();
      media.captions.schedule();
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

  r.get('/api/surprise', ctx => catalog.surprise(ctx.user!.id));
  r.get('/api/saved', (ctx) => {
    const keys = (ctx.query.get('keys') ?? '').split(',');
    if (keys.length > 100 || keys.some(key => !/^[si]\d{1,12}$/.test(key))) throw new HttpError(400, 'Invalid selection.');
    return catalog.savedTitles(ctx.user!.id, keys);
  });

  r.get('/api/prefs', () => catalog.prefs());
  r.put('/api/prefs/:key', async (ctx) => {
    const key = ctx.params.key;
    if (!PREF_KEY.test(key)) throw new HttpError(400, 'Unknown preference.');
    const body = await ctx.body();
    const value = JSON.stringify(body.value ?? null);
    if (value.length > MAX_PREF_BYTES) throw new HttpError(400, 'Preference is too large.');
    catalog.setPref(key, value);
    return { ok: true };
  });

  route('GET /api/upscale', async () => media.readyUpscaleStatus());

  function captionSetupFor(ctx: Ctx) {
    const status = media.captionSetup.status();
    return ctx.local ? status : { ...status, whisperPath: '', captionModelPath: '' };
  }

  route('GET /api/captions/setup', (ctx) => captionSetupFor(ctx));

  route('POST /api/captions/setup', (ctx) => {
    media.captionSetup.start();
    return captionSetupFor(ctx);
  });

  route('GET /api/settings', async (ctx) => {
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
      upscale: { available: upscale.available, reason: upscale.reason },
      canChangePrograms: ctx.local,
      commit: d.updater?.()?.runningCommit ?? (await installedCommit()) ?? null,
      autoUpdate: !!d.updater?.() && store.config.autoUpdate,
    };
  });

  route('PUT /api/settings', async (ctx) => {
    const body = await ctx.body();
    const allowed: (keyof Config)[] = [
      'ffmpegPath', 'ffprobePath', 'hwAccel', 'vaapiDevice', 'maxTranscodes', 'maxHlsCacheBytes', 'scanIntervalMinutes',
      'translateTitles', 'ollamaUrl', 'translateModel', 'upscale', 'autoCaptions', 'whisperPath', 'captionModelPath', 'organizeShows',
    ];
    const patch: Partial<Config> = {};
    for (const k of allowed) if (k in body) (patch as any)[k] = body[k];
    // A paired device that could pick the ffmpeg program could run anything on this computer, and its cookie
    // travels over plain HTTP unless there's an HTTPS proxy in front.
    if (!ctx.local && LOCAL_ONLY_SETTINGS.some((k) => k in patch && patch[k] !== store.config[k])) {
      throw new HttpError(403, 'Program paths and local model settings can only be changed on the computer running Rubicon.', 'HOST_ONLY');
    }
    if ('ollamaUrl' in patch && !isLocalOllama(String(patch.ollamaUrl))) {
      throw new HttpError(400, 'The Ollama address must be on this computer, such as http://127.0.0.1:11434.');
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
  route('GET /api/updates', updateStatus);
  route('PUT /api/updates', async (_ctx, body) => {
    const updater = d.updater?.();
    if (!updater) throw new HttpError(409, 'Updates are unavailable for this server launch.');
    const { automatic } = await body();
    store.update({ autoUpdate: automatic });
    updater.preferenceChanged();
    return updateStatus();
  });
  route('POST /api/updates/check', () => {
    const updater = d.updater?.();
    if (!updater) throw new HttpError(409, 'Updates are unavailable for this server launch.');
    updater.checkNow();
    return updateStatus();
  });

  let loadingLocations: ReturnType<typeof systemLocations> | undefined;
  const roots = () => loadingLocations ??= systemLocations().finally(() => { loadingLocations = undefined; });

  route('GET /api/fs', async (ctx) => {
    const folder = ctx.query.get('path') || (process.platform === 'win32' ? '' : '/');
    return folder ? listFolder(folder, ctx.query.get('files') === '1') : { path: '', parent: null, dirs: await roots() };
  });

  route('GET /api/fs/locations', async () => ({ platform: process.platform, roots: await roots(), mounts: catalog.listMounts() }));
  route('GET /api/fs/mounts', () => catalog.listMounts());
  route('POST /api/fs/mounts', async (_ctx, body) => {
    const folder = storagePath((await body()).path);
    await checkFolder(folder);
    return catalog.addMount(folder, storageKey(folder));
  });
  route('DELETE /api/fs/mounts/:id', (ctx) => {
    catalog.removeMount(intParam(ctx, 'id'));
    return { ok: true };
  });

  let searches = 0;
  route('GET /api/fs/search', async (ctx) => {
    if (searches >= 2) throw new HttpError(429, 'Other folder searches are running. Try again in a moment.');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    ctx.res.once('close', cancel);
    searches++;
    try {
      return await searchFolder(ctx.query.get('path') ?? '', ctx.query.get('q') ?? '', ctx.query.get('kind') ?? 'all', controller.signal);
    } finally {
      searches--;
      ctx.res.off('close', cancel);
    }
  });
}

async function validateLibrary(body: any, existing: string[] = []): Promise<{ name: string; type: 'movies' | 'shows'; paths: string[] }> {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new HttpError(400, 'Give the library a name.');
  if (body.type !== 'movies' && body.type !== 'shows') throw new HttpError(400, 'Library type must be movies or shows.');
  if (!Array.isArray(body.paths) || body.paths.length === 0) throw new HttpError(400, 'Add at least one folder.');
  const paths = new Map<string, string>();
  for (const p of body.paths) {
    // Keep the original spelling of saved paths, including drives that are temporarily offline.
    const abs = existing.includes(p) ? p : storagePath(p);
    const key = storageKey(abs);
    if (paths.has(key)) continue;
    const saved = existing.find((folder) => storageKey(folder) === key);
    if (!saved) await checkFolder(abs);
    paths.set(key, saved ?? abs);
  }
  return { name, type: body.type, paths: [...paths.values()] };
}
