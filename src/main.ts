import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerRoutes } from './api.ts';
import { Auth } from './auth.ts';
import { ConfigStore } from './config.ts';
import { openDb } from './db.ts';
import { FFmpeg } from './ffmpeg.ts';
import { HttpError, Router, parseCookies, readJson, sendJson, serveStatic, type Ctx } from './http.ts';
import { MediaService } from './media.ts';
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
  /** Secret that unlocks /api/control/* for the Windows tray app. Defaults to RUBICON_CONTROL_TOKEN. */
  controlToken?: string;
}

export async function startServer(opts: StartOptions = {}) {
  const store = new ConfigStore(opts.dataDir);
  const cfg = store.config;
  const db = openDb(store.path('library.db'));
  const ff = new FFmpeg(() => store.config);
  const auth = new Auth(db);
  const pairing = new Pairing();
  const port = opts.port ?? cfg.port;
  const host = opts.host ?? cfg.host;
  const controlToken = opts.controlToken ?? process.env.RUBICON_CONTROL_TOKEN ?? '';
  delete process.env.RUBICON_CONTROL_TOKEN; // Keep it out of ffmpeg's environment.
  const scanner = new Scanner(db, ff);
  const media = new MediaService(db, ff, store);
  const log = opts.quiet ? () => {} : console.log;

  let scanTimer: NodeJS.Timeout | undefined;
  const scheduleScans = () => {
    clearInterval(scanTimer);
    const minutes = store.config.scanIntervalMinutes;
    if (minutes > 0) scanTimer = setInterval(() => scanner.enqueueAll(), minutes * 60_000);
  };

  const router = new Router();
  registerRoutes(router, {
    db, auth, pairing, store, ff, scanner, media, host,
    onConfigChange: () => {
      ff.refreshPaths();
      scheduleScans();
    },
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    for (const [name, value] of SECURITY_HEADERS) res.setHeader(name, value);
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
        return serveStatic(req, res, WEB_ROOT, url.pathname);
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
      const user = local || device ? auth.household : null;
      const routeKey = `${method} ${url.pathname}`;
      if (url.pathname.startsWith('/api/control/')) {
        if (!controlToken || !bearer || !sameSecret(bearer, controlToken)) throw new HttpError(401, 'Control token required.');
      } else if (!user && !PUBLIC_ROUTES.has(routeKey)) {
        throw new HttpError(401, 'Pair this device to continue.');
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
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const actualPort = (server.address() as { port: number }).port;

  const versions = await ff.version();
  log(`Rubicon is running.`);
  log(`  Data folder: ${store.dataDir}`);
  if (!versions.ffmpeg || !versions.ffprobe) {
    log(`  WARNING: ffmpeg/ffprobe not found (tried "${ff.ffmpeg}" and "${ff.ffprobe}").`);
    log(`  Install ffmpeg, put it on PATH or in the bin folder, or set ffmpegPath/ffprobePath in ${store.file}.`);
  } else {
    log(`  ${versions.ffmpeg}`);
  }
  for (const addr of listenAddresses(host)) log(`  Open http://${addr}:${actualPort}`);

  scheduleScans();
  scanner.enqueueAll();

  const close = async () => {
    clearInterval(scanTimer);
    media.stopAll();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  };
  return { server, port: actualPort, store, db, scanner, close };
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

function sameSecret(a: string, b: string) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await startServer().catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.error(`Port is already in use. Set a different "port" in the config file or RUBICON_PORT.`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Shutting down…');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The Windows tray app runs the server without a console, so it can't send Ctrl+C. It closes stdin instead.
  if (process.env.RUBICON_SHUTDOWN_ON_STDIN_CLOSE === '1') {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
}
