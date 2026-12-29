import path from 'node:path';
import { HttpError, type Ctx, type ErrorCode, type Router } from '../http.ts';
import {
  folderKey, insideFolder, isAgentRequest, isLibraryLockPath, lockOwner, unlockToken, UNLOCK_COOKIE,
  type LockedFolder,
} from '../lock.ts';
import { resolveRealPath, storagePath } from '../storage.ts';
import { canManage, requireManager } from './access.ts';
import { intParam, requireLocal, route, type Deps } from './helpers.ts';

function unlockCookie(ctx: Ctx, token: string, clear = false) {
  // No Max-Age: the browser forgets it when it closes, which locks the folders again on that device.
  const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${UNLOCK_COOKIE}=${clear ? '' : encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${clear ? '; Max-Age=0' : ''}${secure}`;
}

function folderOut(ctx: Ctx, f: LockedFolder) {
  return {
    id: f.id,
    name: f.name,
    ...(ctx.local && !isLibraryLockPath(f.path) ? { path: f.path } : {}),
    addedAt: f.addedAt,
  };
}

/** What "lock this" means for something in a library. A folder that holds a whole library folder would hide more than was chosen. */
function lockPath(target: { folder: string | null; roots: string[] } | null, file?: string): string {
  if (!target) throw new HttpError(404, 'That is no longer in the library.');
  const holdsRoot = (folder: string) => target.roots.some((root) => insideFolder(folderKey(root), folderKey(folder)));
  if (target.folder && !holdsRoot(target.folder)) return target.folder;
  if (file) return file;
  throw new HttpError(400, 'This is a library’s own folder. Lock the folders inside it instead.');
}

// ---- Folders locked with a PIN (src/lock.ts) -----------------------------------------------
// Each locked folder has its own PIN, and each device unlocks for itself. A device only hears about the locked
// folders it has unlocked, so it can't learn what else is locked.
export function registerLockRoutes(r: Router, d: Deps) {
  const { catalog, media, locks } = d;

  /** A folder this device unlocked, or 404: one it hasn't unlocked might as well not exist. */
  function unlockedFolder(ctx: Ctx) {
    if (isAgentRequest(ctx.req)) {
      throw new HttpError(403, 'Models and agents cannot unlock or reset locked folders.', 'AGENT_FORBIDDEN' as ErrorCode);
    }
    const id = intParam(ctx, 'id');
    const found = locks.unlockedFolders(unlockToken(ctx.req), lockOwner(ctx)).find((f) => f.id === id);
    if (!found) throw new HttpError(404, 'Unlock that folder first.');
    return found;
  }

  route(r, 'GET /api/lock', (ctx) => {
    const owner = lockOwner(ctx);
    const agent = isAgentRequest(ctx.req);
    const token = agent ? undefined : unlockToken(ctx.req);
    return {
      unlocked: locks.unlockedFolders(token, owner).map((f) => folderOut(ctx, f)),
      lockedCount: agent || !canManage(ctx) ? 0 : locks.lockedCount(token, owner),
      expiresIn: locks.expiresIn(token, owner),
      retryAfter: locks.retryAfter(owner),
      pausedForEveryone: locks.pausedForEveryone,
      canReset: ctx.local,
    };
  });

  route(r, 'POST /api/lock/unlock', async (ctx, body) => {
    if (isAgentRequest(ctx.req)) {
      throw new HttpError(403, 'Models and agents cannot unlock or reset locked folders.', 'AGENT_FORBIDDEN' as ErrorCode);
    }
    const { pin } = await body();
    const { token, opened } = await locks.unlock(pin, lockOwner(ctx), unlockToken(ctx.req));
    ctx.res.setHeader('Set-Cookie', unlockCookie(ctx, token));
    return { opened };
  });

  route(r, 'POST /api/lock/lock', async (ctx, body) => {
    const { id, library } = await body();
    const token = unlockToken(ctx.req);
    const owner = lockOwner(ctx);
    if (library !== undefined) {
      const lib = catalog.getLibrary(library);
      if (lib) {
        for (const lockId of locks.libraryLockIds(lib.id, lib.paths)) locks.lock(token, owner, lockId);
      }
      await media.stopHiddenSessions(owner, token);
      return { ok: true };
    }
    locks.lock(token, owner, id);
    if (id === undefined) ctx.res.setHeader('Set-Cookie', unlockCookie(ctx, '', true));
    await media.stopHiddenSessions(owner, token);
    return { ok: true };
  });

  route(r, 'POST /api/lock/folders', async (ctx, body) => {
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
      requireManager(ctx); // Any folder on the server, not only one shown in a library.
      folder = storagePath(chosen);
      const real = await resolveRealPath(folder);
      if (locks.hidden(folder) || (real !== folder && locks.hidden(real))) {
        throw new HttpError(404, 'Rubicon cannot find that folder.');
      }
    } else {
      throw new HttpError(400, 'Choose a folder to lock.');
    }
    return folderOut(ctx, await locks.add(folder, pin));
  });

  route(r, 'PUT /api/lock/folders/:id', async (ctx, body) => {
    const folder = unlockedFolder(ctx);
    await locks.changePin(folder.id, (await body()).pin);
    return { ok: true };
  });

  route(r, 'DELETE /api/lock/folders/:id', (ctx) => {
    locks.remove(unlockedFolder(ctx).id);
    return { ok: true };
  });

  /** A forgotten PIN: someone at the computer running Rubicon can remove the lock from a folder they name. */
  route(r, 'POST /api/lock/reset', async (ctx, body) => {
    if (isAgentRequest(ctx.req)) {
      throw new HttpError(403, 'Models and agents cannot unlock or reset locked folders.', 'AGENT_FORBIDDEN' as ErrorCode);
    }
    requireLocal(ctx, 'A forgotten PIN can only be reset on the computer running Rubicon.');
    const folder = storagePath((await body()).path);
    return { removed: locks.removePath(folder) };
  });
}
