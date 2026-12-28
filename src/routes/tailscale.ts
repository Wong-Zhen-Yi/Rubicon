// HTTP routes for Rubicon Tailscale integration & multi-system drive sync.
// Strictly enforces PIN-locked folder boundaries: locked folders are never listed, shared, or browsable.
import os from 'node:os';
import { HttpError, type Router } from '../http.ts';
import { folderOpenError, listFolder, resolveRealPath, storagePath, systemLocations } from '../storage.ts';
import { TailscaleManager, type SharedSystemPayload } from '../tailscale.ts';
import { requireManager } from './access.ts';
import { requireLocal, route, type Deps } from './helpers.ts';

export function registerTailscaleRoutes(r: Router, d: Deps, sharedManager?: TailscaleManager) {
  let tsInstance: TailscaleManager | null = sharedManager ?? null;
  const ts = () => (tsInstance ??= new TailscaleManager(d.store.dataDir, {
    host: d.host || d.store.config.host,
    port: d.store.config.port,
  }));
  const { catalog, locks } = d;

  const isVisible = async (entry: { path: string }) => {
    if (locks.hidden(entry.path)) return false;
    const real = await resolveRealPath(entry.path);
    return real === entry.path || !locks.hidden(real);
  };
  const filterVisible = async <T extends { path: string }>(entries: T[]): Promise<T[]> => {
    if (!locks?.any) return entries;
    const keep = await Promise.all(entries.map(isVisible));
    return entries.filter((_, i) => keep[i]);
  };

  route(r, 'GET /api/tailscale/status', async (ctx) => {
    requireManager(ctx);
    if (ctx.query.get('refresh') === '1') return ts().syncAllDrives();
    if (ctx.query.get('auto') === '1') return ts().ensureFresh(60_000);
    return ts().status(false);
  });

  r.add('PUT', '/api/tailscale/settings', async (ctx) => {
    requireManager(ctx);
    const body = (await ctx.body()) as { enabled?: boolean; trustTailnet?: boolean; syncDrives?: boolean; peerPort?: number } | null;
    if (!body || typeof body !== 'object') throw new HttpError(400, 'Invalid Tailscale settings payload.');
    if ('trustTailnet' in body || 'enabled' in body) {
      requireLocal(ctx, 'Tailscale sync can only be turned on or off from the computer running Rubicon.');
    }
    ts().updateSettings({
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(typeof body.trustTailnet === 'boolean' ? { trustTailnet: body.trustTailnet } : {}),
      ...(typeof body.syncDrives === 'boolean' ? { syncDrives: body.syncDrives } : {}),
      ...(typeof body.peerPort === 'number' ? { peerPort: body.peerPort } : {}),
    });
    if (body.enabled === true || (body.trustTailnet === true && body.syncDrives !== false)) {
      return ts().syncAllDrives();
    }
    return ts().status(false);
  });

  r.add('POST', '/api/tailscale/sync', async (ctx) => {
    requireManager(ctx);
    return ts().syncAllDrives();
  });

  route(r, 'GET /api/tailscale/drives', async (ctx) => {
    requireManager(ctx);
    if (ctx.query.get('auto') === '1') await ts().ensureFresh(60_000);
    return { drives: ts().getSyncedDrives() };
  });

  r.add('POST', '/api/tailscale/peers', async (ctx) => {
    requireManager(ctx);
    const body = (await ctx.body()) as { name?: string; address?: string; port?: number } | null;
    if (!body?.address || typeof body.address !== 'string') {
      throw new HttpError(400, 'Provide a Tailscale IP or MagicDNS hostname.');
    }
    try {
      const peer = ts().addManualPeer({ name: body.name, address: body.address, port: body.port });
      const status = await ts().syncAllDrives();
      return { ok: true, peer, status };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('DELETE', '/api/tailscale/peers/:id', async (ctx) => {
    requireManager(ctx);
    if (!ts().removeManualPeer(ctx.params.id)) throw new HttpError(404, 'Tailscale peer not found.');
    return { ok: true, status: await ts().status(false) };
  });

  // Peer-to-peer drive share endpoint: reports this computer's non-locked drives & mounts to connected Tailnet systems.
  r.add('GET', '/api/tailscale/share', async (): Promise<SharedSystemPayload> => {
    const roots = await filterVisible(await systemLocations());
    const mounts = await filterVisible(catalog.listMounts());
    const seen = new Set<string>();
    const drives: { name: string; path: string; kind: 'root' | 'mount' }[] = [];
    for (const m of mounts) {
      seen.add(m.path);
      drives.push({ name: m.path, path: m.path, kind: 'mount' });
    }
    for (const rt of roots) {
      if (seen.has(rt.path)) continue;
      seen.add(rt.path);
      drives.push({ name: rt.name, path: rt.path, kind: 'root' });
    }
    return {
      systemName: os.hostname(),
      platform: process.platform,
      port: d.store.config.port,
      drives,
    };
  });

  // Peer-to-peer remote folder browse endpoint: strictly hides PIN-locked folders.
  r.add('GET', '/api/tailscale/share/fs', async (ctx) => {
    const folder = ctx.query.get('path') || (process.platform === 'win32' ? '' : '/');
    if (!folder) {
      return { path: '', parent: null, dirs: await filterVisible(await systemLocations()) };
    }
    const abs = storagePath(folder);
    const real = await resolveRealPath(abs);
    if (locks.hidden(abs) || (real !== abs && locks.hidden(real))) {
      throw folderOpenError();
    }
    const { skipped, ...out } = await listFolder(abs, ctx.query.get('files') === '1', (entry) => !locks.hidden(entry));
    return {
      ...out,
      dirs: await filterVisible(out.dirs),
      ...(out.files ? { files: await filterVisible(out.files) } : {}),
      ...(skipped && !locks.any ? { skipped } : {}),
    };
  });

  // Local proxy to browse a connected Tailscale peer's synced drive.
  r.add('GET', '/api/tailscale/peers/:peerId/fs', async (ctx) => {
    requireManager(ctx);
    const folder = ctx.query.get('path') || '';
    const includeFiles = ctx.query.get('files') === '1';
    try {
      return await ts().browsePeerFolder(ctx.params.peerId, folder, includeFiles);
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
  });
}
