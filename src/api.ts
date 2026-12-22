import net from 'node:net';
import path from 'node:path';
import type { Auth } from './auth.ts';
import { isGallery, type Catalog } from './catalog.ts';
import { HW_ACCELS, type Config, type ConfigStore } from './config.ts';
import { checkResponse, ContractError, readRequest, type PairingStatus, type RequestOf, type ResponseOf, type RouteKey } from './contracts/index.ts';
import { now } from './db.ts';
import { WatchEvents } from './events.ts';
import type { FFmpeg } from './ffmpeg.ts';
import { HttpError, parseCookies, readBody, type Ctx, type Router } from './http.ts';
import { folderKey, insideFolder, isLibraryLockPath, lockOwner, unlockToken, UNLOCK_COOKIE, type LockedFolder, type Locks } from './lock.ts';
import type { MediaService } from './media.ts';
import { MAX_ANIMATED_THUMB_BYTES, MAX_THUMB_BYTES } from './media/models.ts';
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
  locks: Locks;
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
const LOCAL_ONLY_SETTINGS: (keyof Config)[] = ['ffmpegPath', 'ffprobePath', 'ollamaUrl', 'translateModel', 'whisperPath', 'captionModelPath', 'blenderPath'];

/** View choices the web app remembers for the household: `sort.<library id>` and `libraryView`. */
const PREF_KEY = /^(sort\.\d{1,9}|libraryView)$/;
const MAX_PREF_BYTES = 512;

export function registerRoutes(r: Router, d: Deps) {
  const { catalog, auth, pairing, store, scanner, media, locks } = d;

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
    || auth.devices().some((dev) => dev.id === ctx.device?.id && dev.pairedAt === ctx.device.pairedAt), undefined, (ctx, items) => {
    if (!locks.any) return items;
    const token = unlockToken(ctx.req);
    const owner = lockOwner(ctx);
    return items.filter((i) => {
      const loc = catalog.itemLocation(i.itemId);
      return !loc || locks.visibleTo(token, owner, loc.path, loc.libraryId);
    });
  });
  catalog.onWatchChange = (changes, cursor) => events.publish(changes, cursor);

  /** Ends everything an unpaired device still has open. */
  function revoke(token: string) {
    events.closeOwner(token);
    locks.forgetOwner(`device:${token}`);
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
  route('GET /api/libraries', () => catalog.listLibraries().map((l) => (
    locks.libraryLockIds(l.id, l.paths).length ? { ...l, locked: true } : l
  )));

  route('GET /api/libraries/:id', (ctx) => {
    const out = catalog.browseLibrary(ctx.user!.id, intParam(ctx, 'id'), ctx.query.get('sort'), ctx.query.get('order'));
    if (!out) throw new HttpError(404, 'Library not found.');
    return out;
  });

  /** `offset` and `limit` of a page of photos or models: at most 500, 200 when not asked. */
  function pageParams(ctx: Ctx) {
    const offset = Number(ctx.query.get('offset') ?? 0);
    const limit = Number(ctx.query.get('limit') ?? 200);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new HttpError(400, 'Ask for between 1 and 500 at a time, from a position of 0 or more.');
    }
    return { offset, limit };
  }

  route('GET /api/libraries/:id/photos', (ctx) => {
    const library = catalog.getLibrary(intParam(ctx, 'id'));
    if (!library || library.type !== 'photos') throw new HttpError(404, 'Photos library not found.');
    const { offset, limit } = pageParams(ctx);
    return { library, ...catalog.photoPage({ libraryId: library.id }, offset, limit) };
  });

  route('GET /api/albums/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    const album = catalog.album(id);
    if (!album) throw new HttpError(404, 'That album is no longer in the library.');
    const { offset, limit } = pageParams(ctx);
    if (catalog.albumKind(id) === 'models') return { album, ...catalog.modelPage({ albumId: album.id }, offset, limit) };
    return { album, ...catalog.photoPage({ albumId: album.id }, offset, limit) };
  });

  route('GET /api/libraries/:id/models', (ctx) => {
    const library = catalog.getLibrary(intParam(ctx, 'id'));
    if (!library || library.type !== 'models') throw new HttpError(404, '3D models library not found.');
    const { offset, limit } = pageParams(ctx);
    return { library, ...catalog.modelPage({ libraryId: library.id }, offset, limit) };
  });

  route('GET /api/models/:id', async (ctx) => {
    const scope = ctx.query.get('in') === 'all' ? 'all' : 'album';
    const found = catalog.modelDetail(intParam(ctx, 'id'), scope);
    if (!found) throw new HttpError(404, 'That model is no longer in the library.');
    const model = media.model(found.id);
    const out = {
      ...found,
      canView: model.format !== 'blend' || (await media.models.canConvert()),
      hasThumb: media.models.hasThumb(model),
    };
    // Paired phones see the file name; the folder path stays on this computer.
    if (!ctx.local) {
      const { path: _path, ...rest } = out;
      return rest;
    }
    return out;
  });

  route('GET /api/photos/:id', (ctx) => {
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
    return { ok: true };
  });
  r.get('/api/models/:id/files/*', (ctx) => media.models.file(ctx.req, ctx.res, media.model(intParam(ctx, 'id')), ctx.params['*']));
  r.get('/api/models/:id/view.glb', (ctx) => media.models.view(ctx.req, ctx.res, media.model(intParam(ctx, 'id'))));
  r.get('/api/models/:id/download', (ctx) => media.models.download(ctx.req, ctx.res, media.model(intParam(ctx, 'id'))));

  // ---- Folders locked with a PIN (src/lock.ts) -----------------------------------------------
  // Each locked folder has its own PIN, and each device unlocks for itself. A device only hears about the locked
  // folders it has unlocked, so it can't learn what else is locked.
  function unlockCookie(ctx: Ctx, token: string, clear = false) {
    // No Max-Age: the browser forgets it when it closes, which locks the folders again on that device.
    const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `${UNLOCK_COOKIE}=${clear ? '' : encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${clear ? '; Max-Age=0' : ''}${secure}`;
  }
  const folderOut = (ctx: Ctx, f: LockedFolder) => ({
    id: f.id,
    name: f.name,
    ...(ctx.local && !isLibraryLockPath(f.path) ? { path: f.path } : {}),
    addedAt: f.addedAt,
  });
  /** A folder this device unlocked, or 404: one it hasn't unlocked might as well not exist. */
  function unlockedFolder(ctx: Ctx) {
    const id = intParam(ctx, 'id');
    const found = locks.unlockedFolders(unlockToken(ctx.req), lockOwner(ctx)).find((f) => f.id === id);
    if (!found) throw new HttpError(404, 'Unlock that folder first.');
    return found;
  }
  /** What "lock this" means for something in a library. A folder that holds a whole library folder would hide more than was chosen. */
  function lockPath(target: { folder: string | null; roots: string[] } | null, file?: string): string {
    if (!target) throw new HttpError(404, 'That is no longer in the library.');
    const holdsRoot = (folder: string) => target.roots.some((root) => insideFolder(folderKey(root), folderKey(folder)));
    if (target.folder && !holdsRoot(target.folder)) return target.folder;
    if (file) return file;
    throw new HttpError(400, 'This is a library’s own folder. Lock the folders inside it instead.');
  }

  route('GET /api/lock', (ctx) => {
    const owner = lockOwner(ctx);
    const token = unlockToken(ctx.req);
    return {
      unlocked: locks.unlockedFolders(token, owner).map((f) => folderOut(ctx, f)),
      expiresIn: locks.expiresIn(token, owner),
      retryAfter: locks.retryAfter(owner),
      pausedForEveryone: locks.pausedForEveryone,
      canReset: ctx.local,
    };
  });

  route('POST /api/lock/unlock', async (ctx, body) => {
    const { pin } = await body();
    const { token, opened } = await locks.unlock(pin, lockOwner(ctx), unlockToken(ctx.req));
    ctx.res.setHeader('Set-Cookie', unlockCookie(ctx, token));
    return { opened };
  });

  route('POST /api/lock/lock', async (ctx, body) => {
    const { id, library } = await body();
    const token = unlockToken(ctx.req);
    const owner = lockOwner(ctx);
    if (library !== undefined) {
      const lib = catalog.getLibrary(library);
      if (lib) {
        for (const lockId of locks.libraryLockIds(lib.id, lib.paths)) locks.lock(token, owner, lockId);
      }
      return { ok: true };
    }
    locks.lock(token, owner, id);
    if (id === undefined) ctx.res.setHeader('Set-Cookie', unlockCookie(ctx, '', true));
    return { ok: true };
  });

  route('POST /api/lock/folders', async (ctx, body) => {
    const { pin, item, series, album, library, path: chosen } = await body();
    if (library !== undefined) {
      const lib = catalog.getLibrary(library);
      if (!lib) throw new HttpError(404, 'Library not found.');
      if (lib.wholeComputer || !lib.paths.length || lib.paths.some((p) => locks.isRootFolder(p))) {
        return folderOut(ctx, await locks.addLibrary(lib.id, pin));
      }
      const added = await locks.addMany(lib.paths, pin);
      return folderOut(ctx, added[0]);
    }
    let folder: string;
    if (item !== undefined) {
      const row = catalog.findItem(item);
      if (!row) throw new HttpError(404, 'That item is no longer in the library.');
      folder = lockPath({ folder: path.dirname(row.path), roots: catalog.libraryPaths(row.library_id) }, row.path);
    } else if (series !== undefined) {
      folder = lockPath(catalog.seriesFolder(series));
    } else if (album !== undefined) {
      folder = lockPath(catalog.albumFolder(album));
    } else if (chosen !== undefined) {
      folder = storagePath(chosen);
      if (locks.hidden(folder)) throw new HttpError(404, 'Rubicon cannot find that folder.');
    } else {
      throw new HttpError(400, 'Choose a folder to lock.');
    }
    return folderOut(ctx, await locks.add(folder, pin));
  });

  route('PUT /api/lock/folders/:id', async (ctx, body) => {
    const folder = unlockedFolder(ctx);
    await locks.changePin(folder.id, (await body()).pin);
    return { ok: true };
  });

  route('DELETE /api/lock/folders/:id', (ctx) => {
    locks.remove(unlockedFolder(ctx).id);
    return { ok: true };
  });

  /** A forgotten PIN: someone at the computer running Rubicon can remove the lock from a folder they name. */
  route('POST /api/lock/reset', async (ctx, body) => {
    requireLocal(ctx, 'A forgotten PIN can only be reset on the computer running Rubicon.');
    const folder = storagePath((await body()).path);
    return { removed: locks.removePath(folder) };
  });

  // ---- Administration ---------------------------------------------------------------------
  r.post('/api/libraries', async (ctx) => {
    const { name, type, paths, wholeComputer } = await validateLibrary(await ctx.body());
    const lib = catalog.createLibrary(name, type, paths, wholeComputer);
    scanner.enqueue([lib.id]);
    return lib;
  });

  r.put('/api/libraries/:id', async (ctx) => {
    const id = intParam(ctx, 'id');
    const lib = catalog.getLibrary(id);
    if (!lib) throw new HttpError(404, 'Library not found.');
    const saved = catalog.libraryPaths(id);
    const { name, paths, wholeComputer } = await validateLibrary({ ...(await ctx.body()), type: lib.type }, saved);
    // Keep the locked folders this device can't see: it couldn't have meant to remove them.
    const locked = saved.filter((p) => locks.hidden(p) && !paths.includes(p));
    const out = catalog.updateLibrary(id, name, [...paths, ...locked], wholeComputer);
    if (!out) throw new HttpError(404, 'Library not found.');
    scanner.enqueue([id]);
    return out;
  });

  r.delete('/api/libraries/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    if (scanner.status.running && scanner.status.libraryId === id) throw new HttpError(409, 'This library is being scanned. Delete it when the scan finishes.');
    catalog.deleteLibrary(id);
    locks.removeLibrary(id);
    return { ok: true };
  });

  function scanStatusFor(ctx: Ctx) {
    const s = scanner.status;
    const hideLib = s.libraryId != null && !catalog.getLibrary(s.libraryId);
    const roots = catalog.listRootScans().filter((r) => !locks.hidden(r.root) && !locks.hiddenLibrary(r.libraryId));
    return {
      ...s,
      ...(hideLib ? { libraryId: null, libraryName: null } : {}),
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
      'blenderPath',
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

  // Locked folders are left out of the folder browser too, and can't be opened or searched.
  const notLocked = (entry: { path: string }) => !locks.hidden(entry.path);
  const cannotOpen = () => new HttpError(400, 'Rubicon cannot open that folder. Check that it is connected and accessible to the server.');
  route('GET /api/fs', async (ctx) => {
    const folder = ctx.query.get('path') || (process.platform === 'win32' ? '' : '/');
    if (!folder) return { path: '', parent: null, dirs: (await roots()).filter(notLocked) };
    if (locks.hidden(folder)) throw cannotOpen();
    const out = await listFolder(folder, ctx.query.get('files') === '1');
    return { ...out, dirs: out.dirs.filter(notLocked), ...(out.files ? { files: out.files.filter(notLocked) } : {}) };
  });

  route('GET /api/fs/locations', async () => ({
    platform: process.platform, roots: (await roots()).filter(notLocked), mounts: catalog.listMounts().filter(notLocked),
  }));
  route('GET /api/fs/mounts', () => catalog.listMounts().filter(notLocked));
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
      const from = ctx.query.get('path') ?? '';
      if (from && locks.hidden(from)) throw new HttpError(400, 'Rubicon cannot search that folder.');
      const out = await searchFolder(from, ctx.query.get('q') ?? '', ctx.query.get('kind') ?? 'all', controller.signal);
      return { ...out, matches: out.matches.filter(notLocked) };
    } finally {
      searches--;
      ctx.res.off('close', cancel);
    }
  });
}

async function validateLibrary(body: any, existing: string[] = []): Promise<{
  name: string; type: 'movies' | 'shows' | 'photos' | 'models'; paths: string[]; wholeComputer: boolean;
}> {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new HttpError(400, 'Give the library a name.');
  if (body.type !== 'movies' && body.type !== 'shows' && body.type !== 'photos' && body.type !== 'models') {
    throw new HttpError(400, 'Library type must be movies, shows, photos or models.');
  }
  // A whole-computer photos or 3D models library finds its folders at each scan.
  if (isGallery(body.type) && body.wholeComputer === true) return { name, type: body.type, paths: [], wholeComputer: true };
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
  return { name, type: body.type, paths: [...paths.values()], wholeComputer: false };
}
