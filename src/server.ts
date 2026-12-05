import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerRoutes } from './api.ts';
import { Auth } from './auth.ts';
import { ConfigStore } from './config.ts';
import { Catalog } from './catalog.ts';
import { openDb } from './db.ts';
import { FFmpeg } from './ffmpeg.ts';
import { HttpError, Router, createStaticHandler, parseCookies, readJson, sendJson, type Ctx } from './http.ts';
import { isHlsMediaFile, isPlayMediaFile, MediaService } from './media.ts';
import { isOwnAddress, networkAddresses } from './network.ts';
import { Pairing } from './pairing.ts';
import { Scanner } from './scanner.ts';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const PUBLIC_ROUTES = new Set(['POST /api/pair/redeem']);

export interface StartOptions {
  dataDir?: string;
  port?: number;
  host?: string;
  quiet?: boolean;
  liveWeb?: boolean;
  log?: (line: string) => void;
  /** Secret that unlocks /api/control/* for the Windows tray app. Defaults to RUBICON_CONTROL_TOKEN. */
  controlToken?: string;
}

export async function startServer(opts: StartOptions = {}) {
  const serveWeb = createStaticHandler(WEB_ROOT, opts.liveWeb);
  const store = new ConfigStore(opts.dataDir);
  const cfg = store.config;
  const db = openDb(store.path('library.db'));
  const ff = new FFmpeg(() => store.config);
  const auth = new Auth(db);
  const pairing = new Pairing(db);
  const port = opts.port ?? cfg.port;
  const host = opts.host ?? cfg.host;
  const controlToken = opts.controlToken ?? process.env.RUBICON_CONTROL_TOKEN ?? '';
  delete process.env.RUBICON_CONTROL_TOKEN; // Keep it out of ffmpeg's environment.
  const catalog = new Catalog(db);
  const scanner = new Scanner(catalog, ff);
  const media = new MediaService(catalog, ff, store);
  const log = opts.quiet ? () => {} : opts.log ?? console.log;

  let scanTimer: NodeJS.Timeout | undefined;
  const scheduleScans = () => {
    clearInterval(scanTimer);
    const minutes = store.config.scanIntervalMinutes;
    if (minutes > 0) scanTimer = setInterval(() => scanner.enqueueAll(), minutes * 60_000);
  };

  const router = new Router();
  registerRoutes(router, {
    catalog, auth, pairing, store, ff, scanner, media, host,
    onConfigChange: () => {
      ff.refreshPaths();
      scheduleScans();
    },
  });

  let activeRequests = 0;
  let lastActivity = Date.now();
  const server = http.createServer(async (req, res) => {
    activeRequests++;
    const complete = new Promise<void>((resolve) => res.once('close', resolve));
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    for (const [name, value] of SECURITY_HEADERS) res.setHeader(name, value);
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
        return serveWeb(req, res, url.pathname);
      }
      const match = router.match(method, url.pathname);
      if (match === null) throw new HttpError(404, 'No such API endpoint.');
      if (match === 'method') throw new HttpError(405, 'Method not allowed.');

      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      // Being on this computer, or holding the cookie, is ambient authority: a browser applies it to requests any web
      // page makes. Stop other sites from using it to play or probe the library, or to start conversions.
      if (!bearer && !fromOwnPages(req)) throw new HttpError(403, 'Requests from other websites are not allowed.');
      const cookies = parseCookies(req.headers.cookie);
      // ovs_session: devices paired before the rename to Rubicon.
      const cookie = cookies.rubicon_session ?? cookies.ovs_session;
      const token = bearer ?? cookie;
      // No accounts: this computer is trusted, and other devices are trusted once paired.
      const local = isLocalRequest(req, store.config.trustLocal);
      const device = local ? null : auth.deviceForToken(token);
      let user = local || device ? auth.household : null;
      const routeKey = `${method} ${url.pathname}`;
      if (url.pathname.startsWith('/api/control/')) {
        if (!controlToken || !bearer || !sameSecret(bearer, controlToken)) throw new HttpError(401, 'Control token required.');
      } else if (!user && !PUBLIC_ROUTES.has(routeKey)) {
        // Native mobile media engines (iOS AVPlayer, WKWebView, Android WebView) often omit session cookies
        // when fetching <video> URLs and HLS segments. Authorize media requests by their unguessable 192-bit
        // playback session ID, while still checking that the owning paired device has not been revoked.
        const sid = (method === 'GET' || method === 'HEAD') ? sessionMediaId(url.pathname) : null;
        if (sid && media.authorizePlaySession(sid, auth) === 'ok') {
          user = auth.household;
        } else {
          throw new HttpError(401, 'Pair this device to continue.');
        }
      }
      // Cookie sessions need a custom header on writes; browsers will not add one cross-site without CORS.
      if (!bearer && method !== 'GET' && method !== 'HEAD' && !req.headers['x-requested-with']) {
        throw new HttpError(403, 'Missing X-Requested-With header.');
      }

      let bodyPromise: Promise<any> | undefined;
      const ctx: Ctx = {
        req, res, params: match.params, query: url.searchParams, user, local, device, token,
        body: () => (bodyPromise ??= readJson(req)),
      };
      const result = await match.handler(ctx);
      if (!res.headersSent && !res.writableEnded) sendJson(res, 200, result ?? { ok: true });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(`[http] ${method} ${url.pathname}:`, err);
      const message = err instanceof HttpError ? err.message : 'The server hit an unexpected error. Check the server log for details.';
      if (!res.headersSent) sendJson(res, status, { error: message });
      else res.destroy();
    } finally {
      // Streaming responses can outlive their handlers. An aborted response can also close before its handler returns.
      void complete.then(() => {
        activeRequests--;
        lastActivity = Date.now();
      });
    }
  });

  const versions = await ff.version();
  if (!versions.ffmpeg || !versions.ffprobe) {
    const missing = [!versions.ffmpeg && 'ffmpeg', !versions.ffprobe && 'ffprobe'].filter(Boolean).join(', ');
    log(`  WARNING: Could not run ${missing}.`);
    log(`  Install ffmpeg, put it on PATH or in the bin folder, or set ffmpegPath/ffprobePath in ${store.file}.`);
  }

  // Long-running video streams and 4s HLS segment fetches must never trip Node's default 5s keep-alive or 5m request timeouts.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const actualPort = (server.address() as { port: number }).port;

  log(`Rubicon is running.`);
  log(`  Data folder: ${store.dataDir}`);
  if (versions.ffmpeg && versions.ffprobe) log(`  ${versions.ffmpeg}`);
  for (const addr of listenAddresses(host)) log(`  Open http://${addr}:${actualPort}`);

  scheduleScans();
  scanner.enqueueAll();

  const close = async () => {
    clearInterval(scanTimer);
    const stopping = media.stopAll();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await stopping;
    db.close();
  };
  const isIdle = () => activeRequests === 0 && Date.now() - lastActivity >= 2_000 && !scanner.status.running && !media.busy;
  return { server, port: actualPort, store, db, scanner, close, isIdle };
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
  ['Content-Security-Policy', "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"],
  ['X-Frame-Options', 'DENY'],
  ['Cross-Origin-Resource-Policy', 'same-origin'],
  ['X-Content-Type-Options', 'nosniff'],
  ['Referrer-Policy', 'same-origin'],
];

function sessionMediaId(pathname: string): string | null {
  const play = /^\/api\/play\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (play && isPlayMediaFile(play[2])) return play[1];
  const hls = /^\/api\/hls\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (hls && isHlsMediaFile(hls[2])) return hls[1];
  return null;
}

function sameSecret(a: string, b: string) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}
