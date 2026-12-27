import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Auth, tokenKey } from './auth.ts';
import { ConfigStore } from './config.ts';
import { openDb } from './db.ts';
import { HttpError, Router, createStaticHandler, heldCopy, parseCookies, readJson, sendJson, sendNotModified, type Ctx } from './http.ts';
import { isAgentRequest, Locks, lockOwner, unlockToken } from './lock.ts';
import { isOwnAddress, isTailnetPeer, networkAddresses, tailscaleAddresses } from './network.ts';
import { Pairing } from './pairing.ts';
import { watchForUpdates, type Updater } from './update.ts';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
/** Listings made only from library.db, the title language and what the request may see: see `listingRevision`. */
const LISTING_ROUTE = /^\/api\/(?:home|libraries(?:\/\d+(?:\/(?:photos|models))?)?|series\/\d+|albums\/\d+)$/;
const PUBLIC_ROUTES = new Set(['POST /api/pair/redeem']);
/** What the pairing screens ask for: the start page's QR code, "Pair a device" and the tray's pairing window. */
const PAIRING_ROUTE = /^\/api\/(?:control\/)?pair(?:\/|$)/;
/** Reads that open pages repeat by themselves: status polling, live updates and what those bring in. */
const AUTOMATIC_READ = /^\/api\/(?:activity|captions\/setup|events|jobs(?:\/.*)?|lock|pair\/[^/]+|scan|studio\/(?:3d|obs)\/events|translate|updates)$/;
/** Pages send this with any other request that nobody asked for, such as loading a list again after a live update. */
const BACKGROUND_HEADER = 'x-rubicon-background';
/** Opening a title: the graphics card is checked right away, since it may be needed in a moment. */
const PLAYBACK_ROUTE = /^\/api\/(?:items|play|hls)\//;
/** Background work stays off this long after a pairing screen last asked for something. Open ones ask every 30 s. */
const PAIRING_OPEN_MS = 90_000;
/** And this long after a new device has paired. */
const JUST_PAIRED_MS = 5 * 60_000;
/** The graphics card is checked for conversions this long after starting, unless a title is opened before. */
const WARM_UP_MS = 60_000;

export interface StartOptions {
  dataDir?: string;
  port?: number;
  host?: string;
  quiet?: boolean;
  liveWeb?: boolean;
  log?: (line: string) => void;
  /** Secret that unlocks /api/control/* for the Windows tray app. Defaults to RUBICON_CONTROL_TOKEN. */
  controlToken?: string;
  /**
   * Headless start: listen with only pairing and device trust ready, and load the library, ffmpeg, scans and
   * playback when a trusted client (a paired phone, this computer or the tray app) first calls the API.
   */
  lazy?: boolean;
  /** A supervised server can restart in place once an update has been installed. */
  updates?: { commit: string; restart: () => void };
  /** Pre-render 3D model folder covers in the background with a local headless Chromium browser when available. */
  prewarmModels?: boolean;
  /** Replaces the check that the computer is free before drawing covers. For tests. */
  coversMayRun?: (drawing: boolean) => Promise<boolean>;
  /** How long background work stays off while a pairing screen is open, and after a device paired. For tests. */
  pairingQuietMs?: { open: number; paired: number };
}

type Library = Awaited<ReturnType<typeof loadLibrary>>;

/** Everything a client needs beyond pairing: catalog, ffmpeg, scanner, playback and the API routes. */
async function loadLibrary(core: {
  db: DatabaseSync; store: ConfigStore; auth: Auth; pairing: Pairing; host: string;
  updater: () => Updater | undefined;
  prewarm?: { origin: () => string | null; token: string };
  coversMayRun?: (drawing: boolean) => Promise<boolean>;
  isRubiconActive: (cooldownMs: number) => boolean;
  /** Whether someone is pairing a device, when only the pairing screen may do anything. */
  pairingNow: () => boolean;
}) {
  const [
    { registerRoutes }, { Catalog }, { FFmpeg }, { DEFAULT_APP_COOLDOWN_MS, PcIdleMonitor, coversMayRun },
    { MediaService, isHlsMediaFile, isPlayMediaFile }, { Scanner }, { TitleTranslator },
    { computerRoots, computerFolderFilter }, { sampleSystemMemory },
  ] = await Promise.all([
    import('./api.ts'), import('./catalog.ts'), import('./ffmpeg.ts'), import('./idle.ts'),
    import('./media.ts'), import('./scanner.ts'), import('./translate.ts'),
    import('./photo-roots.ts'), import('./job-queue.ts'),
  ]);
  const { db, store, auth, pairing, host } = core;
  const ff = new FFmpeg(() => store.config);
  const catalog = new Catalog(db);
  // Folders locked with a PIN are hidden from requests that haven't unlocked them; the files on disk never change.
  const locks = new Locks(db);
  catalog.rowFilter = locks.filter;
  // Covers get their own monitor: the scanner's shows why scans are waiting, and each compares CPU use with its last look.
  const coverMonitor = new PcIdleMonitor({
    thresholdSeconds: () => store.config.scanIdleMinutes * 60,
    isRubiconActive: () => core.isRubiconActive(DEFAULT_APP_COOLDOWN_MS),
  });
  const media = new MediaService(catalog, ff, store, locks, core.prewarm, async (drawing) => {
    if (core.pairingNow()) return false;
    if (core.coversMayRun) return core.coversMayRun(drawing);
    // macOS counts reclaimable memory as used, so its free memory says little.
    const memory = process.platform === 'darwin' ? null : sampleSystemMemory();
    return coversMayRun(await coverMonitor.check(), drawing, store.config.scanIdleMinutes * 60, memory);
  }, core.pairingNow);
  const idleMonitor = new PcIdleMonitor({
    thresholdSeconds: () => store.config.scanIdleMinutes * 60,
    isPlaybackBusy: () => media.busy,
    isRubiconActive: () => core.isRubiconActive(DEFAULT_APP_COOLDOWN_MS),
  });
  const scanner = new Scanner(catalog, ff, () => store.config.organizeShows, {
    computerRoots: () => computerRoots(),
    // A whole-computer search for photos or 3D models stays out of Rubicon's own data (cached thumbnails) and the
    // video libraries' folders.
    computerFolders: () => computerFolderFilter([
      store.dataDir,
      ...catalog.listLibraries().filter((l) => l.type === 'movies' || l.type === 'shows').flatMap((l) => l.paths),
    ]),
    idle: {
      enabled: () => store.config.scanOnlyWhenIdle || core.pairingNow(),
      check: async () => !core.pairingNow() && (!store.config.scanOnlyWhenIdle || idleMonitor.check()),
    },
  }, locks);
  const translator = new TitleTranslator(db, () => store.config, fetch, locks);
  translator.quiet = core.pairingNow;
  catalog.englishTitles = store.config.translateTitles;
  scanner.onIdle = () => {
    translator.schedule();
    media.captions.schedule();
    void media.photos.prune((ids) => catalog.photoVersions(ids)).catch(() => {});
    void media.models.prune((ids) => catalog.modelVersions(ids)).catch(() => {});
    void media.pruneCaches().catch(() => {});
    media.modelThumbs.schedule();
  };
  let scanTimer: NodeJS.Timeout | undefined;
  let connectionTimer: NodeJS.Timeout | undefined;
  let closed = false;
  let organizingShows = store.config.organizeShows;
  let scanOnlyWhenIdle = store.config.scanOnlyWhenIdle;
  let scanIdleMinutes = store.config.scanIdleMinutes;
  let blenderPath = store.config.blenderPath;
  let ffmpegPath = store.config.ffmpegPath;
  let ffprobePath = store.config.ffprobePath;
  const scheduleScans = () => {
    clearInterval(scanTimer);
    const minutes = store.config.scanIntervalMinutes;
    if (minutes > 0) scanTimer = setInterval(() => scanner.enqueueAll({ automatic: true }), minutes * 60_000).unref();
  };
  const scheduleConnectionCheck = () => {
    clearTimeout(connectionTimer);
    if (closed) return;
    // Check frequently while a drive is offline; back off to 60s when every root is online to avoid idle disk wakeups.
    const delay = scanner.hasOfflineRoots() ? 15_000 : 60_000;
    connectionTimer = setTimeout(() => {
      void scanner.checkConnections().catch(() => {}).finally(scheduleConnectionCheck);
    }, delay).unref();
  };
  const router = new Router();
  registerRoutes(router, {
    catalog, auth, pairing, store, ff, scanner, media, locks, host, translator, idleMonitor, updater: core.updater,
    onConfigChange: (config) => {
      const ffChanged = config.ffmpegPath !== ffmpegPath || config.ffprobePath !== ffprobePath;
      if (ffChanged) {
        ffmpegPath = config.ffmpegPath;
        ffprobePath = config.ffprobePath;
        ff.refreshPaths();
        media.resetUpscale();
      }
      media.models.refreshPaths();
      if (config.hwAccel !== 'none') void ff.pickEncoder();
      if (config.upscale) void media.refreshUpscale();
      scheduleScans();
      if (config.scanOnlyWhenIdle !== scanOnlyWhenIdle || config.scanIdleMinutes !== scanIdleMinutes) {
        scanOnlyWhenIdle = config.scanOnlyWhenIdle;
        scanIdleMinutes = config.scanIdleMinutes;
        scanner.onIdlePolicyChange();
      }
      catalog.englishTitles = store.config.translateTitles;
      translator.schedule();
      media.captions.schedule();
      if (config.blenderPath !== blenderPath) {
        blenderPath = config.blenderPath;
        catalog.clearBlendThumbFailures();
        media.modelThumbs.schedule();
      }
      if (config.organizeShows && !organizingShows) scanner.enqueueAll();
      organizingShows = config.organizeShows;
    },
  });
  let warm = false;
  let warmTimer: NodeJS.Timeout | undefined;
  /** Checks the graphics card, so the first playback doesn't wait for it. Never while someone is pairing a device. */
  const warmUp = () => {
    if (warm || closed) return;
    warm = true;
    clearInterval(warmTimer);
    if (store.config.hwAccel !== 'none') void ff.pickEncoder();
    if (store.config.upscale) void media.refreshUpscale();
  };
  // Keyed, so that a client can't read anything from a revision, and new on every start.
  const revisionKey = crypto.randomBytes(32);
  const changesStmt = db.prepare('SELECT total_changes() AS n');
  /**
   * Stands for everything a listing is made from, so an equal one means the client's copy is still right. Any write to
   * library.db changes it: SQLite counts this program's in total_changes() and other programs' in data_version. `local`
   * and `canManage` are part of it because trust in this computer is a setting and library listings omit folder paths
   * for watch-only devices. Null for answers the client must not keep: Shuffle, and everything a device sees while it
   * has a folder unlocked.
   */
  const listingRevision = (url: URL, userId: number, local: boolean, canManage: boolean): string | null => {
    if (!LISTING_ROUTE.test(url.pathname) || url.searchParams.get('sort') === 'random') return null;
    const version = locks.lockedVersion();
    if (version === null) return null;
    const { n } = changesStmt.get() as { n: number };
    return crypto.createHmac('sha256', revisionKey)
      .update(JSON.stringify([version, n, catalog.englishTitles, userId, local, canManage, url.pathname + url.search]))
      .digest('base64url');
  };
  const start = () => {
    warmTimer = setInterval(() => { if (!core.pairingNow()) warmUp(); }, WARM_UP_MS).unref();
    scheduleScans();
    scanner.enqueueAll({ automatic: true });
    scheduleConnectionCheck();
  };
  const onListening = () => {
    media.modelThumbs.schedule();
  };
  const close = async () => {
    closed = true;
    clearInterval(scanTimer);
    clearInterval(warmTimer);
    clearTimeout(connectionTimer);
    translator.stop();
    await Promise.all([scanner.stop(), media.stopAll()]);
  };
  return { ff, scanner, media, locks, router, listingRevision, start, warmUp, onListening, close, isHlsMediaFile, isPlayMediaFile };
}

export async function startServer(opts: StartOptions = {}) {
  const serveWeb = createStaticHandler(WEB_ROOT, opts.liveWeb);
  const store = new ConfigStore(opts.dataDir);
  // Desktop launch and rubicon restart stop the previous server first; a second serve must not share the DB.
  const { assertNoLiveServer } = await import('./restart.ts');
  await assertNoLiveServer(store.dataDir);
  const cfg = store.config;
  const db = openDb(store.path('library.db'));
  const auth = new Auth(db);
  const pairing = new Pairing(db);
  const port = opts.port ?? cfg.port;
  const host = opts.host ?? cfg.host;
  const controlToken = opts.controlToken ?? process.env.RUBICON_CONTROL_TOKEN ?? '';
  delete process.env.RUBICON_CONTROL_TOKEN; // Keep it out of ffmpeg's environment.
  const prewarmToken = opts.prewarmModels ? crypto.randomBytes(32).toString('hex') : '';
  const log = opts.quiet ? () => {} : opts.log ?? console.log;

  let library: Library | null = null;
  let loading: Promise<Library> | null = null;
  let closed = false;
  let listening = false;
  let actualPort = 0;
  let updater: Updater | undefined;
  let startupNotes: string[] = [];
  const prewarmOrigin = () => {
    if (!actualPort) return null;
    const h = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host;
    return `http://${h}:${actualPort}`;
  };
  let activeRequests = 0;
  let lastActivity = Date.now();
  let activeUserRequests = 0;
  let lastUserActivity = 0;
  const isRubiconActive = (cooldownMs: number) =>
    activeUserRequests > 0 || (lastUserActivity > 0 && Date.now() - lastUserActivity < cooldownMs);
  const quietMs = opts.pairingQuietMs ?? { open: PAIRING_OPEN_MS, paired: JUST_PAIRED_MS };
  let pairingUntil = 0;
  const pairingNow = () => Date.now() < pairingUntil;
  /** Someone is pairing a device: background work stops now and stays off for `ms`. */
  const holdBackground = (ms: number) => {
    const already = pairingNow();
    pairingUntil = Math.max(pairingUntil, Date.now() + ms);
    if (!already) library?.media.yieldToPairing();
  };
  let tailnetCache: { checkedAt: number; enabled: boolean } = { checkedAt: 0, enabled: false };
  const tailnetTrustEnabled = () => {
    if (process.env.RUBICON_TRUST_TAILNET === '1') return true;
    const nowMs = Date.now();
    if (nowMs - tailnetCache.checkedAt < 1000) return tailnetCache.enabled;
    let enabled = false;
    try {
      const raw = fs.readFileSync(store.path('compute-links.json'), 'utf8');
      enabled = (JSON.parse(raw) as { trustTailnet?: unknown }).trustTailnet === true;
    } catch {}
    tailnetCache = { checkedAt: nowMs, enabled };
    return enabled;
  };

  /** Loads the library stack once, checks ffmpeg and starts scans. A failed load is retried by the next request. */
  const loadOnce = () => loading ??= (async () => {
    const lib = await loadLibrary({
      db, store, auth, pairing, host, updater: () => updater,
      prewarm: prewarmToken ? { origin: prewarmOrigin, token: prewarmToken } : undefined,
      isRubiconActive, pairingNow, coversMayRun: opts.coversMayRun,
    });
    // A client is waiting for a headless server to load, perhaps to pair: don't make it wait for ffmpeg to answer.
    const notes = ffmpegNotes(lib.ff, store);
    if (!listening) startupNotes = await notes;
    if (closed) {
      await lib.close();
      throw new HttpError(503, 'Rubicon is shutting down.');
    }
    // A headless server reports ffmpeg when it loads; a normal start reports it with the startup lines.
    if (listening) void notes.then((lines) => { if (!closed) lines.forEach((line) => log(line)); }, () => {});
    library = lib;
    lib.start();
    if (listening) lib.onListening();
    return lib;
  })().catch((err) => {
    loading = null;
    throw err;
  });
  if (!opts.lazy) await loadOnce();

  let pairingRouter: Promise<Router> | null = null;
  /** The pairing routes on their own, so that pairing on a headless server never loads the library. */
  const pairingOnly = () => pairingRouter ??= import('./routes/pairing.ts').then(({ registerPairingRoutes }) => {
    const router = new Router();
    // Without a library an unpaired device has nothing open to end.
    registerPairingRoutes(router, { auth, pairing, host }, async () => {});
    return router;
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    // Status polling during an update must leave the server free to restart.
    const polling = url.pathname === '/api/updates' || url.pathname === '/api/activity';
    let counted = !polling || (method !== 'GET' && method !== 'HEAD');
    let userCounted = false;
    if (counted) activeRequests++;
    const finished = () => {
      if (counted) {
        counted = false;
        activeRequests--;
        lastActivity = Date.now();
      }
      if (userCounted) {
        userCounted = false;
        activeUserRequests--;
        lastUserActivity = Date.now();
      }
    };
    const complete = new Promise<void>((resolve) => res.once('close', resolve));
    for (const [name, value] of SECURITY_HEADERS) res.setHeader(name, value);
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
        return serveWeb(req, res, url.pathname);
      }
      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      // Being on this computer, or holding the cookie, is ambient authority: a browser applies it to requests any web
      // page makes. Stop other sites from using it to play or probe the library, or to start conversions.
      if (!bearer && !fromOwnPages(req)) throw new HttpError(403, 'Requests from other websites are not allowed.');
      const cookies = parseCookies(req.headers.cookie);
      // ovs_session: devices paired before the rename to Rubicon.
      const cookie = cookies.rubicon_session ?? cookies.ovs_session;
      const token = bearer ?? cookie;
      // Internal headless pre-warmer: loopback-only, restricted to /api/models/*, and never sees locked folders.
      const prewarm = !!prewarmToken && !!bearer && url.pathname.startsWith('/api/models/')
        && isOwnAddress(req.socket.remoteAddress ?? '') && sameSecret(bearer, prewarmToken);
      // No accounts: this computer is trusted, and other devices are trusted once paired.
      const local = !prewarm && isLocalRequest(req, store.config.trustLocal);
      const device = local || prewarm ? null : auth.deviceForToken(token);
      // Tailscale network linking: either RUBICON_TRUST_TAILNET=1 or opt-in trustTailnet in Compute & Link settings.
      // Gives other devices on the same Tailscale network the household profile without manual pairing codes,
      // while keeping host-only powers (`local`) and locked folders strictly protected.
      const tailnet = !local && !device && !prewarm && tailnetTrustEnabled() && isTailnetRequest(req);
      let user = local || device || tailnet || prewarm ? auth.household : null;
      const routeKey = `${method} ${url.pathname}`;
      const control = url.pathname.startsWith('/api/control/');
      const controlOk = control && !!controlToken && !!bearer && sameSecret(bearer, controlToken);
      // A headless server answers strangers without loading anything; only a trusted client loads the library.
      if (!library && !user && !controlOk && !PUBLIC_ROUTES.has(routeKey)) {
        throw new HttpError(401, control ? 'Control token required.' : 'Pair this device to continue.', control ? undefined : 'UNPAIRED');
      }
      // Cookie sessions need a custom header on writes; browsers will not add one cross-site without CORS.
      if (!bearer && method !== 'GET' && method !== 'HEAD' && !req.headers['x-requested-with']) {
        throw new HttpError(403, 'Missing X-Requested-With header.');
      }

      // Public redeem: check the code before loadOnce so a wrong/empty probe never starts ffmpeg/scans.
      let peekedBody: unknown;
      if (!library && !user && !controlOk && routeKey === 'POST /api/pair/redeem') {
        peekedBody = await readJson(req);
        const code = peekedBody && typeof peekedBody === 'object' && 'code' in peekedBody
          ? (peekedBody as { code: unknown }).code
          : undefined;
        pairing.assertRedeemable(code);
      }

      const alone = library ? null : (await pairingOnly()).match(method, url.pathname);
      const lib = library ?? (alone && alone !== 'method' ? null : await loadOnce());
      const match = lib ? lib.router.match(method, url.pathname) : alone;
      if (match === null) throw new HttpError(404, 'No such API endpoint.');
      if (match === 'method') throw new HttpError(405, 'Method not allowed.');

      if (control) {
        if (!controlOk) throw new HttpError(401, 'Control token required.');
      } else if (!user && !PUBLIC_ROUTES.has(routeKey)) {
        // Native mobile media engines (iOS AVPlayer, WKWebView, Android WebView) often omit session cookies
        // when fetching <video> URLs and HLS segments. Authorize media requests by their unguessable 192-bit
        // playback session ID, while still checking that the owning paired device has not been revoked.
        const sid = lib && (method === 'GET' || method === 'HEAD') ? sessionMediaId(lib, url.pathname) : null;
        if (sid && lib?.media.authorizePlaySession(sid, auth) === 'ok') {
          user = auth.household;
        } else {
          throw new HttpError(401, 'Pair this device to continue.', 'UNPAIRED');
        }
      }

      const pairingRoute = PAIRING_ROUTE.test(url.pathname);
      if (pairingRoute && !PUBLIC_ROUTES.has(routeKey)) holdBackground(quietMs.open);

      let bodyPromise: Promise<any> | undefined;
      const ctx: Ctx = {
        req, res, params: match.params, query: url.searchParams, user, local, device, token: token && tokenKey(token),
        body: () => (bodyPromise ??= peekedBody !== undefined ? Promise.resolve(peekedBody) : readJson(req)),
        keepOpen: finished,
      };
      const isEventStream = url.pathname === '/api/events' || url.pathname === '/api/studio/3d/events';
      // Each request sees only the locked folders its device has unlocked (src/lock.ts). What a page asks for by
      // itself doesn't count as using the device, so an open page alone doesn't keep folders unlocked.
      const automatic = req.headers[BACKGROUND_HEADER] !== undefined
        || ((method === 'GET' || method === 'HEAD') && AUTOMATIC_READ.test(url.pathname));
      const renew = !automatic && !prewarm;
      // Real user/CLI/agent activity immediately pauses any running automatic background scan.
      const passiveRead = (method === 'GET' || method === 'HEAD') && (
        polling || url.pathname === '/api/scan' || url.pathname === '/api/lock'
        || isEventStream || control
      );
      if (!prewarm && !passiveRead) {
        userCounted = true;
        activeUserRequests++;
        lastUserActivity = Date.now();
        lib?.scanner.notifyActivity();
        lib?.media.modelThumbs.yieldToUser();
        if (!pairingRoute && (!pairingNow() || PLAYBACK_ROUTE.test(url.pathname))) lib?.warmUp();
      }
      let revision: string | null = null;
      const handle = () => {
        if (lib && user && method === 'GET') revision = lib.listingRevision(url, user.id, local, local || device?.canManage === true);
        const held = revision && heldCopy(req);
        return held && held.revision === revision ? sendNotModified(res, held.tag) : match.handler(ctx);
      };
      const result = lib
        ? await lib.locks.run(res, unlockToken(req), lockOwner(ctx), renew, handle, { denyUnlock: isAgentRequest(req) || prewarm })
        : await handle();
      if (routeKey === 'POST /api/pair/redeem') holdBackground(quietMs.paired);
      if (!res.headersSent && !res.writableEnded) await sendJson(res, 200, result ?? { ok: true }, revision);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(`[http] ${method} ${url.pathname}:`, err);
      const message = err instanceof HttpError ? err.message : 'The server hit an unexpected error. Check the server log for details.';
      const code = err instanceof HttpError ? err.code : undefined;
      if (!res.headersSent) sendJson(res, status, code ? { error: message, code } : { error: message });
      else res.destroy();
    } finally {
      // Streaming responses can outlive their handlers. An aborted response can also close before its handler returns.
      void complete.then(finished);
    }
  });

  // Long-running video streams and 4s HLS segment fetches must never trip Node's default 5s keep-alive or 5m request timeouts.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  actualPort = (server.address() as { port: number }).port;
  listening = true;
  library?.onListening();

  log(`Rubicon is running.`);
  log(`  Data folder: ${store.dataDir}`);
  startupNotes.forEach((line) => log(line));
  if (!library) log('  Headless: the library loads when a paired device or this computer connects.');
  for (const addr of listenAddresses(host)) log(`  Open http://${addr}:${actualPort}`);

  const close = async () => {
    closed = true;
    updater?.stop();
    server.closeAllConnections();
    const serverClosed = new Promise<void>((r) => server.close(() => r()));
    await loading?.catch(() => {}); // A load still in progress closes itself once it sees `closed`.
    await Promise.all([library?.close(), serverClosed]);
    db.close();
  };
  const isIdle = () => activeRequests === 0 && Date.now() - lastActivity >= 2_000
    && (!library || (!library.scanner.status.running && !library.media.busy));
  if (opts.updates) {
    updater = watchForUpdates(opts.updates.commit, () => store.config.autoUpdate, () => isIdle() && !pairingNow(), opts.updates.restart);
  }
  return {
    server, port: actualPort, store, db, close, isIdle,
    /** Whether the library stack is loaded (always true unless started with `lazy`). */
    get loaded() { return library !== null; },
    /** Whether background work is off because someone is pairing a device. */
    get pairingNow() { return pairingNow(); },
    /** The scanner. Throws on a headless server whose library has not loaded yet. */
    get scanner() {
      if (!library) throw new Error('The library has not loaded yet.');
      return library.scanner;
    },
    /** The background 3D model cover pre-warmer. Throws on a headless server whose library has not loaded yet. */
    get modelThumbs() {
      if (!library) throw new Error('The library has not loaded yet.');
      return library.media.modelThumbs;
    },
  };
}

async function ffmpegNotes(ff: { version(): Promise<{ ffmpeg: string | null; ffprobe: string | null }> }, store: ConfigStore) {
  const versions = await ff.version();
  if (versions.ffmpeg && versions.ffprobe) return [`  ${versions.ffmpeg}`];
  const missing = [!versions.ffmpeg && 'ffmpeg', !versions.ffprobe && 'ffprobe'].filter(Boolean).join(', ');
  return [
    `  WARNING: Could not run ${missing}.`,
    `  Install ffmpeg, put it on PATH or in the bin folder, or set ffmpegPath/ffprobePath in ${store.file}.`,
  ];
}

function listenAddresses(host: string): string[] {
  if (host !== '0.0.0.0' && host !== '::') return [host];
  return ['localhost', ...networkAddresses().map((a) => a.address)];
}

/** Whether a request comes from a browser on this computer, which needs no pairing. */
function isLocalRequest(req: http.IncomingMessage, trustLocal: boolean): boolean {
  if (!trustLocal) return false;
  // A request relayed by a proxy came from somewhere else, even when the proxy itself runs here.
  if (req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip']) return false;
  if (!isOwnAddress(req.socket.remoteAddress ?? '')) return false;
  // The page must have been opened as localhost or an IP address. A domain name could be DNS rebinding: a web
  // page whose domain has been pointed at 127.0.0.1 would otherwise count as this computer.
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || net.isIP(host) !== 0;
}

/** Whether a request reached this computer's Tailscale address directly from another Tailscale device. */
function isTailnetRequest(req: http.IncomingMessage): boolean {
  if (req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip']) return false;
  const localAddress = (req.socket.localAddress ?? '').replace(/^::ffff:/i, '');
  if (!tailscaleAddresses().has(localAddress) || !isTailnetPeer(req.socket.remoteAddress ?? '')) return false;
  // As for local requests: an IP address or MagicDNS name, so a rebound domain can't borrow the trust.
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return net.isIP(host) !== 0 || host.endsWith('.ts.net');
}

/**
 * Whether a browser request came from Rubicon's own pages (or the address bar), going by the Sec-Fetch-Site header
 * browsers add. Requests without it come from other programs or old browsers, which can't be told apart.
 */
function fromOwnPages(req: http.IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

const SECURITY_HEADERS: [string, string][] = [
  // Other sites can't embed the app in a frame (clickjacking) or load its streams, pictures and data.
    // The 3D viewer's decoders for compressed models are WebAssembly run in workers it starts from blob: addresses.
  ['Content-Security-Policy', "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"],
  ['X-Frame-Options', 'DENY'],
  ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'same-origin'],
];

function sessionMediaId(lib: Library, pathname: string): string | null {
  const play = /^\/api\/play\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (play && lib.isPlayMediaFile(play[2])) return play[1];
  const hls = /^\/api\/hls\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (hls && lib.isHlsMediaFile(hls[2])) return hls[1];
  return null;
}

function sameSecret(a: string, b: string) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}
