import { WatchEvents } from './events.ts';
import type { Ctx, Router } from './http.ts';
import { LiveJobReporter } from './live-jobs.ts';
import { isAgentRequest, lockOwner, unlockToken } from './lock.ts';
import { registerCatalogRoutes } from './routes/catalog.ts';
import { registerComputeRoutes } from './routes/compute.ts';
import type { Deps } from './routes/helpers.ts';
import { registerLockRoutes } from './routes/lock.ts';
import { registerPairingRoutes } from './routes/pairing.ts';
import { registerPhotoStudioRoutes } from './routes/photo-studio.ts';
import { registerPlaybackRoutes } from './routes/playback.ts';
import { registerSettingsRoutes } from './routes/settings.ts';
import { registerObsStudioRoutes } from './routes/studio-obs.ts';
import { registerStudio3DRoutes } from './routes/studio3d.ts';
import { registerVideoStudioRoutes } from './routes/video-studio.ts';

export type { Deps } from './routes/helpers.ts';

export function registerRoutes(r: Router, d: Deps) {
  const { catalog, auth, media, locks } = d;

  const events = new WatchEvents(
    (ctx) => ctx.local || auth.devices().some((dev) => dev.id === ctx.device?.id && dev.pairedAt === ctx.device.pairedAt),
    undefined,
    (ctx, items) => {
      if (!locks.any) return items;
      const token = isAgentRequest(ctx.req) ? undefined : unlockToken(ctx.req);
      const owner = lockOwner(ctx);
      return items.filter((i) => {
        const loc = catalog.itemLocation(i.itemId);
        return !loc || locks.visibleTo(token, owner, loc.path, loc.libraryId);
      });
    },
  );
  catalog.onWatchChange = (changes, cursor) => events.publish(changes, cursor);

  /** Ends everything an unpaired device still has open. */
  function revoke(token: string) {
    events.closeOwner(token);
    locks.forgetOwner(`device:${token}`);
    return media.revokeOwner(token);
  }

  let onStudioLiveChange: (() => void) | null = null;
  const studioLive = new LiveJobReporter({
    source: 'studio3d',
    onChange: () => { onStudioLiveChange?.(); },
  });
  let addJobs: ((ctx: Ctx) => void) | null = null;

  registerPairingRoutes(r, d, revoke);
  registerCatalogRoutes(r, d, events, (ctx) => addJobs?.(ctx));
  registerPlaybackRoutes(r, d);
  registerLockRoutes(r, d);
  registerSettingsRoutes(r, d);
  registerStudio3DRoutes(r, d, studioLive);
  registerPhotoStudioRoutes(r, d);
  registerVideoStudioRoutes(r, d);
  registerObsStudioRoutes(r, d);
  registerComputeRoutes(r, d, {
    studioLive,
    setStudioLiveListener: (fn) => { onStudioLiveChange = fn; },
    setJobsStream: (fn) => { addJobs = fn; },
  });
}
