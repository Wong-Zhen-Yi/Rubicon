import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { Device, User } from './auth.ts';

export type ErrorCode =
  | 'UNPAIRED'
  | 'WRONG_PIN'
  | 'PIN_PAUSED'
  | 'HOST_ONLY'
  | 'NOT_MANAGER'
  | 'INVITE_INVALID'
  | 'SOURCE_UNAVAILABLE'
  | 'CAPACITY_BUSY'
  | 'CACHE_FULL'
  | 'UNSUPPORTED_MEDIA';

export class HttpError extends Error {
  status: number;
  code?: ErrorCode;
  constructor(status: number, message: string, code?: ErrorCode) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  /** The shared household profile when the request is allowed in; null otherwise. */
  user: User | null;
  /** The request comes from the computer running the server (see trustLocal in config.ts). */
  local: boolean;
  /** The paired device making the request, when it isn't the local computer. */
  device: Device | null;
  /** Identifies the paired device's sign-in, for telling its sessions apart. A hash: the secret itself stays in the cookie. */
  token: string | undefined;
  body<T = any>(): Promise<T>;
  /** Call for an answer that stays open as long as the client likes, so it doesn't count as the server being busy. */
  keepOpen(): void;
}

export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

interface Route {
  method: string;
  pattern: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];
  private staticByMethod = new Map<string, Map<string, Route>>();
  private staticPaths = new Set<string>();
  private dynamicByMethod = new Map<string, Route[]>();
  private dynamicRoutes: Route[] = [];

  /** `:name` matches one part of the path; a `*` at the end matches the rest of it, slashes too, as `params['*']`. */
  add(method: string, pattern: string, handler: Handler) {
    const keys: string[] = [];
    let source = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:(\w+)/g, (_, k: string) => {
      keys.push(k);
      return '([^/]+)';
    });
    if (source.endsWith('\\*')) {
      keys.push('*');
      source = `${source.slice(0, -2)}(.+)`;
    }
    const re = new RegExp(`^${source}$`);
    const route: Route = { method, pattern, re, keys, handler };
    this.routes.push(route);
    if (keys.length === 0) {
      let bucket = this.staticByMethod.get(method);
      if (!bucket) {
        bucket = new Map();
        this.staticByMethod.set(method, bucket);
      }
      if (!bucket.has(pattern)) bucket.set(pattern, route);
      this.staticPaths.add(pattern);
    } else {
      let list = this.dynamicByMethod.get(method);
      if (!list) {
        list = [];
        this.dynamicByMethod.set(method, list);
      }
      list.push(route);
      this.dynamicRoutes.push(route);
    }
  }

  get(p: string, h: Handler) { this.add('GET', p, h); }
  post(p: string, h: Handler) { this.add('POST', p, h); }
  put(p: string, h: Handler) { this.add('PUT', p, h); }
  delete(p: string, h: Handler) { this.add('DELETE', p, h); }

  /** Registered routes in registration order, for introspection. */
  list(): Array<{ method: string; pattern: string }> {
    return this.routes.map(({ method, pattern }) => ({ method, pattern }));
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | 'method' | null {
    const exact = this.staticByMethod.get(method)?.get(pathname)
      ?? (method === 'HEAD' ? this.staticByMethod.get('GET')?.get(pathname) : undefined);
    if (exact) return { handler: exact.handler, params: {} };

    const checkList = (list: Route[] | undefined) => {
      if (!list) return null;
      for (const r of list) {
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params: Record<string, string> = {};
        for (let i = 0; i < r.keys.length; i++) params[r.keys[i]] = decodePath(m[i + 1]);
        return { handler: r.handler, params };
      }
      return null;
    };

    const matched = checkList(this.dynamicByMethod.get(method))
      ?? (method === 'HEAD' ? checkList(this.dynamicByMethod.get('GET')) : null);
    if (matched) return matched;

    if (this.staticPaths.has(pathname)) return 'method';
    for (const r of this.dynamicRoutes) {
      if (r.method === method || (method === 'HEAD' && r.method === 'GET')) continue;
      if (r.re.test(pathname)) return 'method';
    }
    return null;
  }
}

/** The request body as bytes, refusing more than `limit`. */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    // Too much is refused with an answer the client can read; the rest of what it sends is read and dropped.
    if (Number(req.headers['content-length']) > limit) {
      req.resume();
      return reject(new HttpError(413, 'Request body is too large.'));
    }
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request body is too large.'));
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function readJson(req: IncomingMessage, limit = 1 << 20): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Request body is not valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

type Encoding = 'br' | 'gzip';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

/** Responses already claimed by an async writer (sendFile / sendJson / static handler). */
const claimedResponses = new WeakSet<ServerResponse>();

/** The best compression the client accepts, if any. */
function pickEncoding(req: IncomingMessage): Encoding | null {
  const accepted = new Set<string>();
  for (const part of String(req.headers['accept-encoding'] ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!params.some((p) => /^\s*q=0(\.0*)?\s*$/.test(p))) accepted.add(name);
  }
  return accepted.has('br') ? 'br' : accepted.has('gzip') ? 'gzip' : null;
}

function compressAsync(body: Buffer, enc: Encoding, brotliQuality: number): Promise<Buffer> {
  return enc === 'br'
    ? brotliCompressAsync(body, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length },
      })
    : gzipAsync(body, { level: 6 });
}

/** Smaller than this, compressing saves less than it costs. */
const COMPRESS_MIN_BYTES = 1024;

/** The two halves of the ETag the client sent: the revision its copy was made at, and the hash of its text. */
export function heldCopy(req: IncomingMessage): { tag: string; revision: string; hash: string } | null {
  const m = /"([\w-]+)\.([\w-]+)"/.exec(req.headers['if-none-match'] ?? '');
  return m && { tag: m[0], revision: m[1], hash: m[2] };
}

/** Tells the client that its copy is still right. */
export function sendNotModified(res: ServerResponse, tag: string) {
  res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' });
  res.end();
}

function writeJson(res: ServerResponse, status: number, data: unknown, revision?: string | null): Promise<void> {
  const raw = Buffer.from(JSON.stringify(data));
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  };
  if (revision && status === 200) {
    const hash = createHash('sha256').update(raw).digest('base64url');
    const tag = `"${revision}.${hash}"`;
    // Something changed since the client asked, but not in this answer.
    if (heldCopy(res.req)?.hash === hash) {
      sendNotModified(res, tag);
      return Promise.resolve();
    }
    headers.ETag = tag;
  }
  // Library listings run to hundreds of kilobytes; compressed they are a fraction of that.
  const enc = raw.length >= COMPRESS_MIN_BYTES ? pickEncoding(res.req) : null;
  if (!enc) {
    headers['Content-Length'] = raw.length;
    res.writeHead(status, headers);
    res.end(res.req.method === 'HEAD' ? undefined : raw);
    return Promise.resolve();
  }
  claimedResponses.add(res);
  return compressAsync(raw, enc, 4).then(
    (body) => {
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      headers['Content-Encoding'] = enc;
      headers['Content-Length'] = body.length;
      res.writeHead(status, headers);
      res.end(res.req.method === 'HEAD' ? undefined : body);
    },
    () => {
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      headers['Content-Length'] = raw.length;
      res.writeHead(status, headers);
      res.end(res.req.method === 'HEAD' ? undefined : raw);
    },
  );
}

/** `revision` stands for everything the answer is made from. With one, the client may keep the answer and ask again with its ETag. */
export function sendJson(res: ServerResponse, status: number, data: unknown, revision?: string | null): Promise<void> {
  if (claimedResponses.has(res)) return Promise.resolve();
  return writeJson(res, status, data, revision);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const value = part.slice(i + 1).trim();
    // Cookies on localhost are shared by every port, so another app's badly encoded cookie must not break requests.
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(value);
    } catch {
      out[part.slice(0, i).trim()] = value;
    }
  }
  return out;
}

/** decodeURIComponent for URL paths, answering 400 instead of 500 for malformed escapes. */
function decodePath(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, 'Malformed URL.');
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.vtt': 'text/vtt; charset=utf-8',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

export function mimeFor(file: string) {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** Serve a file with HTTP range support (needed for seeking in direct play). */
export function sendFile(req: IncomingMessage, res: ServerResponse, file: string, opts: { cache?: string; type?: string } = {}): Promise<void> {
  claimedResponses.add(res);
  return fs.promises.stat(file).then(
    (st) => {
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      if (!st.isFile()) {
        res.removeHeader('Content-Disposition');
        return writeJson(res, 404, { error: 'File not found on disk.' });
      }
      const type = opts.type ?? mimeFor(file);
      const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      const headers: Record<string, string | number> = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Last-Modified': st.mtime.toUTCString(),
        ETag: etag,
        'Cache-Control': opts.cache ?? 'no-cache',
      };
      const bytes = writeFileHeaders(req, res, st.size, headers);
      if (!bytes) return;
      const [start, end] = bytes;
      const stream = fs.createReadStream(file, { start, end, highWaterMark: 256 * 1024 });
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    },
    () => {
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      res.removeHeader('Content-Disposition');
      return writeJson(res, 404, { error: 'File not found on disk.' });
    },
  );
}

/** Return the byte bounds to send, or end the response for HEAD, cached or invalid requests. */
function writeFileHeaders(req: IncomingMessage, res: ServerResponse, size: number, headers: Record<string, string | number>) {
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const range = headers['Accept-Ranges'] === 'bytes' ? req.headers.range : undefined;
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (!m[1] && !m[2])) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), size - 1);
    } else {
      start = Math.max(0, size - Number(m[2]));
    }
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  return [start, end] as const;
}

interface StaticAsset {
  body: Buffer;
  type: string;
  modified: string;
  version: string;
  digest: string;
  br?: Buffer;
  gzip?: Buffer;
}

/** Keep the web assets that ship with this server's routes, even if an update replaces them on disk. */
export function createStaticHandler(root: string, live = false) {
  const assets = new Map<string, StaticAsset>();
  const inFlight = new Map<string, Promise<Buffer>>();

  const readAsset = (name: string) => {
    const file = path.join(root, name);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return undefined;
    const version = `${st.size}-${st.mtimeMs}`;
    const cached = assets.get(name);
    if (cached?.version === version) return cached;
    const body = fs.readFileSync(file);
    const asset: StaticAsset = {
      body, version, type: mimeFor(file), modified: st.mtime.toUTCString(),
      digest: createHash('sha256').update(body).digest('hex'),
    };
    assets.set(name, asset);
    return asset;
  };

  if (!live) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
      if (entry.isFile()) readAsset(path.relative(root, path.join(entry.parentPath, entry.name)));
    }
  }

  const compressAsset = (asset: StaticAsset, enc: Encoding): Promise<Buffer> => {
    const key = `${asset.digest}:${enc}`;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = compressAsync(asset.body, enc, 6).then((buf) => {
        asset[enc] = buf;
        return buf;
      }).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }
    return pending;
  };

  const getAsset = live ? readAsset : (name: string) => assets.get(name);
  return (req: IncomingMessage, res: ServerResponse, pathname: string) => {
    const name = path.normalize(decodePath(pathname)).replace(/^([/\\])+/, '');
    if (name.includes('\0')) throw new HttpError(404, 'Not found.');
    const relative = path.relative(root, path.resolve(root, name));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new HttpError(404, 'Not found.');
    }
    const matched = getAsset(relative);
    const asset = matched ?? (path.extname(relative) ? undefined : getAsset('index.html'));
    if (!asset) throw new HttpError(404, 'Not found.');

    const enc = /^(text\/|application\/(json|manifest\+json|wasm)|image\/svg\+xml)/.test(asset.type) ? pickEncoding(req) : null;
    const isVendor = !live && !!matched && (relative.startsWith('vendor/') || relative.startsWith('vendor\\'));
    const headers: Record<string, string | number> = {
      'Content-Type': asset.type,
      ETag: `"${asset.digest}${enc ? `-${enc}` : ''}"`,
      'Last-Modified': asset.modified,
      'Cache-Control': isVendor ? 'public, max-age=604800' : 'no-cache',
      Vary: 'Accept-Encoding',
    };
    if (enc) headers['Content-Encoding'] = enc;
    else headers['Accept-Ranges'] = 'bytes';

    // 304 check before compressing: the ETag depends only on content digest and encoding.
    if (req.headers['if-none-match'] === headers.ETag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }

    if (!enc || asset[enc]) {
      const body = enc ? asset[enc]! : asset.body;
      const bytes = writeFileHeaders(req, res, body.length, headers);
      if (bytes) res.end(body.subarray(bytes[0], bytes[1] + 1));
      return;
    }

    claimedResponses.add(res);
    return compressAsset(asset, enc).then(
      (body) => {
        if (res.destroyed || res.writableEnded || res.headersSent) return;
        const bytes = writeFileHeaders(req, res, body.length, headers);
        if (bytes) res.end(body.subarray(bytes[0], bytes[1] + 1));
      },
      () => {
        if (res.destroyed || res.writableEnded || res.headersSent) return;
        delete headers['Content-Encoding'];
        headers.ETag = `"${asset.digest}"`;
        headers['Accept-Ranges'] = 'bytes';
        const bytes = writeFileHeaders(req, res, asset.body.length, headers);
        if (bytes) res.end(asset.body.subarray(bytes[0], bytes[1] + 1));
      },
    );
  };
}
