import path from 'node:path';
import type { Auth } from '../auth.ts';
import { isGallery, type Catalog } from '../catalog.ts';
import type { Config, ConfigStore } from '../config.ts';
import { checkResponse, ContractError, readRequest, type RequestOf, type ResponseOf, type RouteKey } from '../contracts/index.ts';
import type { FFmpeg } from '../ffmpeg.ts';
import { HttpError, type Ctx, type Router } from '../http.ts';
import type { PcIdleMonitor } from '../idle.ts';
import type { Locks } from '../lock.ts';
import type { MediaService } from '../media.ts';
import type { Pairing } from '../pairing.ts';
import type { Scanner } from '../scanner.ts';
import { checkFolder, resolveRealPath, storageKey, storagePath } from '../storage.ts';
import type { TitleTranslator } from '../translate.ts';
import type { Updater } from '../update.ts';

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
  idleMonitor?: PcIdleMonitor;
  /** Missing only in a server started before titles could be translated, until it restarts. */
  translator?: TitleTranslator;
  updater?: () => Updater | undefined;
  onConfigChange: (cfg: Config) => void;
}

/** Registers a route listed in src/contracts: `body` reads the request, and the answer is checked before it's sent. */
export function route<K extends RouteKey>(
  r: Router,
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

export function intParam(ctx: Ctx, key: string): number {
  const n = Number(ctx.params[key]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${key}.`);
  return n;
}

/** Only the computer running the server (or its tray app) can perform host-only actions. */
export function requireLocal(ctx: Ctx, message = 'New devices can only be paired from the computer running Rubicon.') {
  if (!ctx.local) throw new HttpError(403, message, 'HOST_ONLY');
}

/** `offset` and `limit` of a page of photos or models: at most 500, 200 when not asked. */
export function pageParams(ctx: Ctx) {
  const offset = Number(ctx.query.get('offset') ?? 0);
  const limit = Number(ctx.query.get('limit') ?? 200);
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new HttpError(400, 'Ask for between 1 and 500 at a time, from a position of 0 or more.');
  }
  return { offset, limit };
}

export function scanStatusFor(d: Pick<Deps, 'catalog' | 'scanner' | 'locks'>, ctx: Ctx) {
  const { catalog, scanner, locks } = d;
  const s = scanner.status;
  const hideLib = s.libraryId != null && !catalog.getLibrary(s.libraryId);
  const roots = catalog.listRootScans().filter((r) => !locks.hidden(r.root) && !locks.hiddenLibrary(r.libraryId));
  return {
    ...s,
    ...(hideLib ? { waitingForIdle: false, libraryId: null, libraryName: null, found: 0, processed: 0, added: 0, removed: 0, errors: [] } : {}),
    roots: ctx.local ? roots : roots.map((r) => ({ ...r, root: path.basename(r.root) || 'Folder' })),
  };
}

export async function validateLibrary(
  body: any,
  existing: string[] = [],
  locks?: Pick<Locks, 'hidden'>,
): Promise<{
  name: string;
  type: 'movies' | 'shows' | 'photos' | 'models';
  paths: string[];
  wholeComputer: boolean;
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
    if (!saved) {
      if (locks) {
        const real = await resolveRealPath(abs);
        if (locks.hidden(abs) || (real !== abs && locks.hidden(real))) {
          throw new HttpError(400, 'Rubicon cannot open that folder. Check that it is connected and accessible to the server.');
        }
      }
      await checkFolder(abs);
    }
    paths.set(key, saved ?? abs);
  }
  return { name, type: body.type, paths: [...paths.values()], wholeComputer: false };
}
