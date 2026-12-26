import type { Ctx } from '../http.ts';
import { HttpError } from '../http.ts';

// Paired devices can watch. Managing the server (its folders, libraries, settings and other devices) is for the
// computer running it, and for devices it was allowed on in Settings → Devices.
//
// This file stands alone because a headless server that is updating may already hold an older helpers.ts.

export const canManage = (ctx: Ctx): boolean => ctx.local || ctx.device?.canManage === true;

export function requireManager(ctx: Ctx) {
  if (canManage(ctx)) return;
  throw new HttpError(403, 'This device can watch, but not manage the server. On the computer running Rubicon, '
    + 'allow it under Settings → Devices.', 'NOT_MANAGER');
}

/** A library as `ctx` may see it: where its folders are on the server is only for devices that manage it. */
export function libraryFor<T extends { paths: string[] }>(ctx: Ctx, library: T): T {
  return canManage(ctx) ? library : { ...library, paths: [] };
}
