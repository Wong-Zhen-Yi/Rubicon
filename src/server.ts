import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Access } from './access.ts';
import { Catalog, itemView, localFile } from './catalog.ts';
import { api, ContractError, type RequestOf, type ResponseOf, type RouteKey } from './contracts/index.ts';
import { HttpError, Router, mimeFor, readJson, sendFile, sendJson, type Ctx, type Viewer } from './http.ts';
import { isAgentRequest, Locks, UNLOCK_COOKIE, unlockToken } from './lock.ts';
import { Playback, playView } from './playback.ts';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const publicFiles = new Map([
  ['/', 'index.html'], ['/pair', 'index.html'], ['/app.js', 'app.js'], ['/player.js', 'player.js'],
  ['/hls.js', 'hls.js'], ['/styles.css', 'styles.css'], ['/icon.svg', 'icon.svg'],
]);
const ok = { ok: true } as const;
const missing = () => new HttpError(404, 'This page is unavailable.');
const noStore = { cache: 'no-store' };
type Role = 'public' | 'viewer' | 'host';
const viewerRequired = (viewer: Viewer) => {
  if (!viewer.local && viewer.device === null) throw new HttpError(401, 'Pair this device to watch.', 'UNPAIRED');
};
const hostRequired = (viewer: Viewer) => {
  if (!viewer.local) throw new HttpError(403, 'Open Rubicon on the server computer to do this.', 'HOST_ONLY');
};
function idOf(value: string | number) {
  const id = Number(value);
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(id)) throw missing();
  return id;
}

export async function createServer(options: { dataDir: string; port: number; host?: string; now?: () => number }) {
  const assets = new Map(await Promise.all([...publicFiles].map(async ([route, name]) => [
    route, { data: await readFile(path.join(web, name)), mime: mimeFor(name) },
  ] as const)));
  const host = options.host ?? '0.0.0.0';
  await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
  const dir = await realpath(options.dataDir);
  const db = new DatabaseSync(path.join(dir, 'rubicon-video.sqlite'));
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  const locks = new Locks(db);
  const catalog = new Catalog(db, locks, dir);
  const access = new Access(db, options.now);
  const playback = await Playback.create();
  const router = new Router();
  let port = options.port;

  function json<K extends RouteKey>(key: K, role: Role, action: (ctx: Ctx, body: RequestOf<K>) => ResponseOf<K> | Promise<ResponseOf<K>>) {
    const [method, pattern] = key.split(' ');
    router.add(method, pattern, async (ctx) => {
      if (role === 'viewer') viewerRequired(ctx.viewer);
      if (role === 'host') hostRequired(ctx.viewer);
      const contract = api[key];
      let body: unknown;
      if ('request' in contract) {
        if (!/^application\/json(?:\s*;|$)/i.test(ctx.req.headers['content-type'] ?? '')) {
          throw new HttpError(415, 'Send a JSON request.');
        }
        try {
          body = contract.request.check(await readJson(ctx.req, 8192), '');
        } catch (error) {
          if (error instanceof ContractError) throw new HttpError(400, error.message);
          throw error;
        }
      }
      const response = await action(ctx, body as RequestOf<K>);
      contract.response.validate(response, '');
      await sendJson(ctx.res, 200, response);
    });
  }

  json('GET /api/me', 'public', ({ viewer }) => ({ local: viewer.local, paired: viewer.local || viewer.device !== null }));
  json('POST /api/pair', 'host', () => access.links(port, host));
  json('POST /api/pair/redeem', 'public', ({ res }, { code, name }) => {
    res.setHeader('Set-Cookie', access.redeem(code, name));
    return ok;
  });
  json('GET /api/devices', 'host', () => ({ devices: access.devices() }));
  json('DELETE /api/devices/:id', 'host', ({ params }) => {
    const id = idOf(params.id);
    access.revoke(id);
    locks.forgetOwner('device:' + id);
    playback.stopOwner('device:' + id);
    return ok;
  });

  json('GET /api/libraries', 'host', () => ({ libraries: catalog.libraries() }));
  json('POST /api/libraries', 'host', async (_, body) => ({ id: await catalog.add(body.name, body.kind, body.root) }));
  json('DELETE /api/libraries/:id', 'host', ({ params }) => {
    const id = idOf(params.id);
    catalog.remove(id);
    playback.stopWhere((item) => item.library === id);
    return ok;
  });
  json('POST /api/libraries/:id/scan', 'host', async ({ params }, body) => {
    await catalog.scan(idOf(params.id), body.allowEmpty === true);
    return ok;
  });
  json('GET /api/browse', 'viewer', ({ query }) => {
    const kind = query.get('kind');
    const offset = Math.min(1_000_000, Math.max(0, Math.floor(Number(query.get('offset')) || 0)));
    return catalog.browse(kind === 'movie' || kind === 'tv' ? kind : null, (query.get('q') ?? '').slice(0, 160), offset);
  });
  json('GET /api/items/:id', 'viewer', ({ params }) => itemView(catalog.item(idOf(params.id))));
  json('GET /api/series/:id', 'viewer', ({ params }) => {
    const episodes = catalog.series(params.id);
    return { title: episodes[0].show!, year: episodes[0].year, episodes: episodes.map(itemView) };
  });
  router.get('/api/items/:id/art', async ({ req, res, params, query, viewer }) => {
    viewerRequired(viewer);
    const item = catalog.item(idOf(params.id));
    const scope = query.get('scope') === 'series' ? 'series' : 'item';
    const file = await playback.artwork(item, (candidate) => !locks.hidden(candidate), scope);
    requireCurrent(req, viewer, item.id, item.file);
    if (locks.hidden(file)) throw missing();
    await sendFile(req, res, file, noStore);
  });

  json('POST /api/items/:id/play', 'viewer', async ({ req, params, viewer }, body) => {
    const item = catalog.item(idOf(params.id));
    const session = await playback.start(item, viewer.owner, body, () => requireCurrent(req, viewer, item.id, item.file));
    return playView(session);
  });
  json('DELETE /api/play/:sid', 'viewer', ({ params, viewer }) => {
    playback.get(params.sid, viewer.owner);
    playback.stop(params.sid);
    return ok;
  });
  router.get('/api/play/:sid/subtitles/:key', async ({ req, res, params, viewer }) => {
    viewerRequired(viewer);
    const session = playback.get(params.sid, viewer.owner);
    requireCurrent(req, viewer, session.item.id, session.item.file);
    const data = await playback.subtitle(session, params.key, (candidate) => !locks.hidden(candidate));
    requireCurrent(req, viewer, session.item.id, session.item.file);
    if (session.abort.signal.aborted) throw missing();
    res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Content-Length': data.length });
    res.end(data);
  });
  router.get('/api/play/:sid/:asset', async ({ req, res, params, viewer }) => {
    // Some native players omit cookies. A media-only URL still inherits its session's revocation and folder checks.
    const guest = !viewer.local && viewer.device === null;
    const session = playback.get(params.sid, guest ? undefined : viewer.owner);
    const deviceOwner = session.owner.startsWith('device:') ? Number(session.owner.slice(7)) : null;
    if (deviceOwner !== null && !access.active(deviceOwner)) throw missing();
    requireCurrent(req, viewer, session.item.id, session.item.file);
    const media = await playback.stream(session, params.asset);
    requireCurrent(req, viewer, session.item.id, session.item.file);
    if (session.abort.signal.aborted) throw missing();
    await sendFile(req, res, media.file, { ...noStore, type: media.type, signal: session.abort.signal });
  });

  json('POST /api/items/:id/progress', 'viewer', ({ params }, body) => {
    catalog.progress(catalog.item(idOf(params.id)), body.position, body.duration, body.finished);
    return ok;
  });
  json('PUT /api/items/:id/watched', 'viewer', ({ params }, body) => {
    catalog.mark(catalog.item(idOf(params.id)), body.watched);
    return ok;
  });

  json('GET /api/lock', 'viewer', ({ req, viewer, agent }) => ({
    hidden: !agent && locks.lockedCount(unlockToken(req), viewer.owner) > 0,
    unlocked: agent ? [] : locks.unlockedFolders(unlockToken(req), viewer.owner).map(({ id, name }) => ({ id, name })),
  }));
  json('POST /api/lock/unlock', 'viewer', async ({ req, res, viewer, agent }, body) => {
    humanOnly(agent);
    const { token } = await locks.unlock(body.pin, viewer.owner, unlockToken(req));
    res.setHeader('Set-Cookie', UNLOCK_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Strict');
    return ok;
  });
  json('POST /api/lock/lock', 'viewer', ({ req, res, viewer, agent }) => {
    humanOnly(agent);
    locks.lock(unlockToken(req), viewer.owner);
    playback.stopOwner(viewer.owner);
    res.setHeader('Set-Cookie', UNLOCK_COOKIE + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return ok;
  });
  json('POST /api/lock/folders', 'host', async ({ agent }, body) => {
    humanOnly(agent);
    if ((body.item === undefined) === (body.library === undefined)) throw new HttpError(400, 'Choose a title or a library.');
    const folder = body.item === undefined ? catalog.library(idOf(body.library!)).root : path.dirname(catalog.item(idOf(body.item)).file);
    await locks.add(folder, body.pin);
    playback.stopWhere((item) => locks.isLocked(item.file, item.library));
    return ok;
  });
  json('DELETE /api/lock/folders/:id', 'host', ({ req, params, viewer, agent }) => {
    humanOnly(agent);
    const id = idOf(params.id);
    if (!locks.unlockedFolders(unlockToken(req), viewer.owner).some((lock) => lock.id === id)) throw missing();
    locks.remove(id);
    return ok;
  });
  json('POST /api/lock/reset', 'host', ({ agent }, body) => {
    humanOnly(agent);
    if (!path.isAbsolute(body.path) || !locks.removePath(body.path)) throw missing();
    return ok;
  });

  function humanOnly(agent: boolean) {
    if (agent) throw new HttpError(403, 'Agents cannot manage or unlock locked folders.', 'AGENT_FORBIDDEN');
  }

  function requireCurrent(req: IncomingMessage, viewer: Viewer, id: number, file: string) {
    const item = catalog.item(id);
    if (item.file !== file || (viewer.device !== null && !access.active(viewer.device))
      || !locks.visibleTo(isAgentRequest(req) ? undefined : unlockToken(req), viewer.owner, file, item.library)) {
      throw missing();
    }
  }

  let openRequests = 0;
  const server = createHttpServer(async (req, res) => {
    openRequests++;
    res.once('close', () => { openRequests--; });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:; media-src 'self' blob:");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      const authority = access.authority(req, port);
      const method = req.method ?? 'GET';
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw missing();
      const url = new URL(req.url, authority.origin);
      const safe = method === 'GET' || method === 'HEAD';
      if (!safe && req.headers.origin !== authority.origin) throw new HttpError(403, 'This request must come from Rubicon.');
      const staticFile = safe && assets.get(url.pathname);
      if (staticFile) {
        res.writeHead(200, { 'Content-Type': staticFile.mime, 'Content-Length': staticFile.data.length });
        res.end(method === 'HEAD' ? undefined : staticFile.data);
        return;
      }
      const match = router.match(method, url.pathname);
      if (!match) throw missing();
      if (match === 'method') throw new HttpError(405, 'This method is unavailable.');
      const viewer = access.viewer(req, authority.local);
      const agent = isAgentRequest(req);
      const renew = url.pathname !== '/api/me' && url.pathname !== '/api/lock';
      const ctx = { req, res, viewer, agent, params: match.params, query: url.searchParams };
      await locks.run(res, unlockToken(req), viewer.owner, renew, () => match.handler(ctx), { denyUnlock: agent });
    } catch (error) {
      await respondError(error, res);
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await playback.close();
    db.close();
    throw error;
  }
  ({ port } = server.address() as AddressInfo);
  let closing: Promise<void> | undefined;
  return {
    port,
    isIdle: () => openRequests === 0 && playback.isIdle() && !access.pairing(),
    async close() {
      closing ??= (async () => {
        const ended = new Promise<void>((resolve) => server.close(() => resolve()));
        await playback.close();
        server.closeAllConnections();
        await ended;
        db.close();
      })();
      await closing;
    },
  };
}

async function respondError(error: unknown, res: ServerResponse) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof HttpError) {
    await sendJson(res, error.status, { error: error.message, code: error.code });
  } else {
    console.error('Rubicon could not complete a request.');
    await sendJson(res, 500, { error: 'The server could not complete this request.' });
  }
}
