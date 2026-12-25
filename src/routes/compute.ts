// HTTP routes for Rubicon Compute Link (Computer Link `cl` job offloading + same-Tailscale peer linking).
// Host-only for managing peers and launching outbound offloads; worker endpoint strictly sandboxed to temp dirs.
import fs from 'node:fs';
import path from 'node:path';
import {
  ComputeLinkManager,
  discoverPeers,
  executeWorkerPayload,
  type OffloadTransport,
  type RouteVia,
} from '../compute-link.ts';
import { HttpError, sendFile, sendJson, type Router } from '../http.ts';
import { markExternalToolActive } from '../idle.ts';
import { estimateWorkloadProfile, JobQueue, type JobPriority, type JobStatus } from '../job-queue.ts';
import type { PhotoEditRecipe } from '../photo-edit.ts';
import { resolveRealPath } from '../storage.ts';
import { evalBobPipe, Studio3DStore } from '../studio3d/engine.ts';
import { compileSceneToPipe } from '../studio3d/scene.ts';
import { requireLocal, route, type Deps } from './helpers.ts';

export function registerComputeRoutes(r: Router, d: Deps) {
  let mgrInstance: ComputeLinkManager | null = null;
  const compute = () => {
    if (!mgrInstance) mgrInstance = new ComputeLinkManager(d.store.dataDir);
    return mgrInstance;
  };
  let queueInstance: JobQueue | null = null;
  const jobQueue = () => {
    if (!queueInstance) {
      queueInstance = new JobQueue({
        stateFile: path.join(d.store.dataDir, 'compute', 'queue.json'),
        onActivity: () => { void markExternalToolActive(); },
      });
    }
    return queueInstance;
  };

  route(r, 'GET /api/compute/status', (ctx) => ({
    ...compute().getSettings(),
    peers: compute().listPeers(false),
    jobs: ctx.local ? compute().listJobs() : [],
  }));

  route(r, 'PUT /api/compute/settings', async (ctx, body) => {
    requireLocal(ctx, 'Tailscale linking and offload settings can only be changed from this computer.');
    const reqBody = await body();
    try {
      return compute().updateSettings({
        trustTailnet: reqBody.trustTailnet,
        defaultOffloadPeerId: reqBody.defaultOffloadPeerId,
      });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('GET', '/api/compute/discover', async (ctx) => {
    requireLocal(ctx, 'Peer discovery is only available from this computer.');
    const probe = ctx.query.get('probe') !== '0';
    const port = Number(ctx.query.get('port') || d.store.config.port || 8420);
    return discoverPeers({ probeRubicon: probe, rubiconPort: Number.isInteger(port) && port > 0 ? port : 8420 });
  });

  r.add('POST', '/api/compute/peers', async (ctx) => {
    requireLocal(ctx, 'Linking computers is only allowed from this computer.');
    const body = (await ctx.body()) as {
      id?: string;
      name?: string;
      host?: string;
      tailscaleIp?: string;
      clDevice?: string;
      sshUser?: string;
      remoteWorkDir?: string;
      rubiconPort?: number;
      rubiconToken?: string;
      pairingCode?: string;
      transport?: OffloadTransport;
      via?: RouteVia;
    } | null;
    if (!body?.host?.trim()) throw new HttpError(400, 'Provide host or Tailscale IP.');

    let rubiconToken = body.rubiconToken;
    if (body.pairingCode?.trim()) {
      try {
        const paired = await compute().pairWithPeer(
          body.tailscaleIp?.trim() || body.host.trim(),
          body.rubiconPort ?? 8420,
          body.pairingCode.trim(),
        );
        rubiconToken = paired.token;
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }

    try {
      const peer = compute().upsertPeer({
        id: body.id,
        name: body.name || body.host,
        host: body.host,
        tailscaleIp: body.tailscaleIp,
        clDevice: body.clDevice,
        sshUser: body.sshUser,
        remoteWorkDir: body.remoteWorkDir,
        rubiconPort: body.rubiconPort,
        rubiconToken,
        transport: body.transport,
        via: body.via,
      });
      return { peer: { ...peer, rubiconToken: peer.rubiconToken ? '•••' : undefined } };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  r.add('DELETE', '/api/compute/peers/:id', (ctx) => {
    requireLocal(ctx, 'Unlinking computers is only allowed from this computer.');
    if (!compute().removePeer(ctx.params.id)) throw new HttpError(404, 'Linked computer not found.');
    return { ok: true };
  });

  r.add('POST', '/api/compute/peers/:id/probe', async (ctx) => {
    requireLocal(ctx, 'Probing linked computers is only allowed from this computer.');
    try {
      const peer = await compute().probePeer(ctx.params.id);
      return { peer: { ...peer, rubiconToken: peer.rubiconToken ? '•••' : undefined } };
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : String(err));
    }
  });

  route(r, 'GET /api/compute/jobs', (ctx) => {
    requireLocal(ctx, 'Offload job history is only available from this computer.');
    return { jobs: compute().listJobs() };
  });

  r.add('GET', '/api/compute/jobs/:id', (ctx) => {
    requireLocal(ctx, 'Offload job details are only available from this computer.');
    const job = compute().getJob(ctx.params.id);
    if (!job) throw new HttpError(404, 'Job not found.');
    return { job };
  });

  r.add('POST', '/api/compute/jobs/:id/cancel', (ctx) => {
    requireLocal(ctx, 'Cancelling offload jobs is only allowed from this computer.');
    return { ok: compute().cancelJob(ctx.params.id) };
  });

  r.add('GET', '/api/compute/jobs/:id/output/:file', (ctx) => {
    requireLocal(ctx, 'Offload job outputs are only available from this computer.');
    const full = compute().jobOutputFile(ctx.params.id, ctx.params.file);
    if (!full || !fs.existsSync(full)) throw new HttpError(404, 'Output file not found.');
    const ext = full.toLowerCase();
    const type = ext.endsWith('.png') ? 'image/png'
      : ext.endsWith('.jpg') || ext.endsWith('.jpeg') ? 'image/jpeg'
      : ext.endsWith('.gif') ? 'image/gif'
      : ext.endsWith('.glb') ? 'model/gltf-binary'
      : ext.endsWith('.stl') ? 'model/stl'
      : 'application/octet-stream';
    sendFile(ctx.req, ctx.res, full, { type, cache: 'private, max-age=3600' });
    return null;
  });

  /** Launch an offloaded job on a linked peer (3D Studio project, Bob-Pipe script, photo edit, or custom command). */
  r.add('POST', '/api/compute/jobs', async (ctx) => {
    requireLocal(ctx, 'Offloading jobs is only allowed from this computer.');
    const body = (await ctx.body()) as {
      peerId?: string;
      kind?: 'studio3d_pipe' | 'studio3d_project' | 'photo_edit' | 'command';
      projectId?: string;
      pipe?: string;
      solid?: boolean;
      width?: number;
      height?: number;
      spp?: number;
      format?: 'png' | 'gif' | 'glb' | 'stl' | 'obj';
      photoId?: number;
      photoRecipe?: PhotoEditRecipe;
      command?: string;
      inputFiles?: string[];
      expectedOutputs?: string[];
    } | null;
    if (!body?.kind) throw new HttpError(400, 'Provide job kind.');

    let scene;
    if (body.kind === 'studio3d_project') {
      if (!body.projectId) throw new HttpError(400, 'Provide projectId.');
      const s3d = new Studio3DStore(d.store.dataDir);
      scene = s3d.get(body.projectId) ?? undefined;
      if (!scene) throw new HttpError(404, '3D Studio project not found.');
    }

    let photoPath: string | undefined;
    if (body.kind === 'photo_edit' && typeof body.photoId === 'number') {
      const photo = d.catalog.findPhoto(body.photoId);
      if (!photo) throw new HttpError(404, 'Photo not found.');
      photoPath = photo.path;
    }

    let inputFiles: string[] | undefined;
    if (Array.isArray(body.inputFiles) && body.inputFiles.length) {
      inputFiles = [];
      for (const rawFile of body.inputFiles) {
        if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
        const abs = path.resolve(rawFile.trim());
        const real = await resolveRealPath(abs);
        if (d.locks.hidden(abs) || (real !== abs && d.locks.hidden(real))) {
          throw new HttpError(404, 'Input file not found.');
        }
        inputFiles.push(abs);
      }
    }

    try {
      const job = await compute().runJob({
        peerId: body.peerId,
        kind: body.kind,
        pipe: body.pipe,
        scene,
        solid: body.solid,
        width: body.width,
        height: body.height,
        spp: body.spp,
        format: body.format,
        photoPath,
        photoRecipe: body.photoRecipe,
        command: body.command,
        inputFiles,
        expectedOutputs: body.expectedOutputs,
      });
      return { job };
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * Memory-aware async job queue endpoints: queue multiple 3D, animation, photo, or offload jobs so
   * agents and clients can keep working while Rubicon paces execution against live host memory.
   */
  route(r, 'GET /api/jobs', (ctx) => {
    const statusParam = ctx.query.get('status');
    const validStatus = statusParam === 'queued' || statusParam === 'running' || statusParam === 'done'
      || statusParam === 'failed' || statusParam === 'cancelled'
      ? (statusParam as JobStatus)
      : undefined;
    const limitRaw = Number(ctx.query.get('limit') || 50);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.round(limitRaw)) : 50;
    const st = jobQueue().status({ status: validStatus, limit });
    return ctx.local ? st : { ...st, jobs: [] };
  });

  r.add('GET', '/api/jobs/:id', (ctx) => {
    requireLocal(ctx, 'Job queue details are only available from this computer.');
    const job = jobQueue().get(ctx.params.id);
    if (!job) throw new HttpError(404, 'Queued job not found.');
    return { job };
  });

  r.add('POST', '/api/jobs/:id/cancel', (ctx) => {
    requireLocal(ctx, 'Cancelling queued jobs is only allowed from this computer.');
    const cancelled = jobQueue().cancel(ctx.params.id);
    return { ok: true, cancelled, job: jobQueue().get(ctx.params.id) ?? null };
  });

  r.add('POST', '/api/jobs', async (ctx) => {
    requireLocal(ctx, 'Submitting queued jobs is only allowed from this computer.');
    const body = (await ctx.body()) as {
      kind?: 'studio3d_pipe' | 'studio3d_project' | 'offload';
      label?: string;
      priority?: JobPriority;
      estimatedMemMb?: number;
      timeoutMs?: number;
      pipe?: string;
      projectId?: string;
      solid?: boolean;
      outGlb?: string;
      outStl?: string;
      outObj?: string;
      renderPath?: string;
      width?: number;
      height?: number;
      spp?: number;
      frames?: number;
      fps?: number;
      peerId?: string;
      offloadKind?: 'studio3d_pipe' | 'studio3d_project' | 'photo_edit' | 'command';
      format?: 'png' | 'gif' | 'glb' | 'stl' | 'obj';
      command?: string;
      inputFiles?: string[];
      expectedOutputs?: string[];
    } | null;
    if (!body?.kind) throw new HttpError(400, 'Provide job "kind" ("studio3d_pipe", "studio3d_project", or "offload").');

    if (body.kind === 'studio3d_pipe' || body.kind === 'studio3d_project') {
      let pipe = typeof body.pipe === 'string' ? body.pipe : '';
      if (body.kind === 'studio3d_project') {
        if (!body.projectId) throw new HttpError(400, 'Provide projectId.');
        const s3d = new Studio3DStore(d.store.dataDir);
        const scene = s3d.get(body.projectId);
        if (!scene) throw new HttpError(404, '3D Studio project not found.');
        pipe = compileSceneToPipe(scene).pipe;
      }
      if (!pipe.trim()) throw new HttpError(400, 'Provide "pipe" script source.');
      const profile = estimateWorkloadProfile('studio3d_pipe', {
        render_path: body.renderPath,
        width: body.width,
        height: body.height,
        spp: body.spp,
        frames: body.frames,
        execution: 'local',
      });
      const job = jobQueue().submit({
        kind: body.kind,
        label: body.label || (body.frames && body.frames > 1 ? `${body.kind} (${body.frames}f)` : body.kind),
        lane: profile.lane,
        priority: body.priority,
        estimatedMemMb: body.estimatedMemMb ?? profile.estimatedMemMb,
        timeoutMs: body.timeoutMs ?? profile.timeoutMs,
      }, async (signal) => {
        const res = await evalBobPipe({
          pipe,
          solid: body.solid !== false,
          outGlb: body.outGlb,
          outStl: body.outStl,
          outObj: body.outObj,
          renderPath: body.renderPath,
          size: body.width && body.height ? [body.width, body.height] : undefined,
          spp: body.spp,
          frames: body.frames,
          fps: body.fps,
          signal,
        });
        if (!res.ok) throw new Error(res.error || 'Bob evaluation failed.');
        const { pipe: _omitted, ...compact } = res;
        return compact;
      });
      sendJson(ctx.res, 202, { job, queue: jobQueue().status({ limit: 0 }) });
      return;
    }

    if (body.kind === 'offload') {
      let inputFiles: string[] | undefined;
      if (Array.isArray(body.inputFiles) && body.inputFiles.length) {
        inputFiles = [];
        for (const rawFile of body.inputFiles) {
          if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
          const abs = path.resolve(rawFile.trim());
          const real = await resolveRealPath(abs);
          if (d.locks.hidden(abs) || (real !== abs && d.locks.hidden(real))) {
            throw new HttpError(404, 'Input file not found.');
          }
          inputFiles.push(abs);
        }
      }
      const device = body.peerId || compute().getSettings().defaultOffloadPeerId || 'default';
      const job = jobQueue().submit({
        kind: 'offload',
        label: body.label || `offload:${body.offloadKind ?? 'studio3d_pipe'}`,
        lane: 'offload',
        device,
        priority: body.priority,
        estimatedMemMb: body.estimatedMemMb ?? 64,
        timeoutMs: body.timeoutMs ?? 15 * 60_000,
      }, async () => compute().runJob({
        peerId: body.peerId,
        kind: body.offloadKind ?? 'studio3d_pipe',
        pipe: body.pipe,
        solid: body.solid,
        width: body.width,
        height: body.height,
        spp: body.spp,
        format: body.format,
        command: body.command,
        inputFiles,
        expectedOutputs: body.expectedOutputs,
      }));
      sendJson(ctx.res, 202, { job, queue: jobQueue().status({ limit: 0 }) });
      return;
    }

    throw new HttpError(400, `Unsupported queued job kind "${String(body.kind)}".`);
  });

  /**
   * Sandboxed peer worker endpoint: accepts an offloaded 3D Bob-Pipe or photo edit payload from a trusted
   * Tailscale / paired Rubicon peer, schedules it through this machine's memory-aware JobQueue so concurrent
   * remote offloads never OOM-crash the worker, runs strictly inside a fresh temp folder, and returns the artifact.
   * Never reads or exposes this server's private media library or locked folders.
   */
  r.add('POST', '/api/compute/worker/execute', async (ctx) => {
    const body = (await ctx.body()) as {
      kind?: 'studio3d_pipe' | 'photo_edit';
      pipe?: string;
      solid?: boolean;
      width?: number;
      height?: number;
      spp?: number;
      frames?: number;
      fps?: number;
      format?: 'png' | 'gif' | 'glb' | 'stl' | 'obj';
      photoBase64?: string;
      photoName?: string;
      photoRecipe?: PhotoEditRecipe;
    } | null;
    if (!body?.kind) throw new HttpError(400, 'Missing worker job kind.');
    try {
      const profile = estimateWorkloadProfile(body.kind === 'photo_edit' ? 'photo_edit' : 'studio3d_pipe', {
        render_path: body.format === 'png' || body.format === 'gif' || !body.format ? 'out.png' : undefined,
        width: body.width,
        height: body.height,
        spp: body.spp,
        frames: body.frames,
        execution: 'local',
      });
      const queued = jobQueue().submit({
        kind: `worker:${body.kind}`,
        label: `worker:${body.kind}`,
        lane: profile.lane,
        estimatedMemMb: profile.estimatedMemMb,
        timeoutMs: profile.timeoutMs,
      }, async (signal) => executeWorkerPayload({
        kind: body.kind!,
        pipe: body.pipe,
        solid: body.solid,
        width: body.width,
        height: body.height,
        spp: body.spp,
        frames: body.frames,
        fps: body.fps,
        format: body.format,
        photoBase64: body.photoBase64,
        photoName: body.photoName,
        photoRecipe: body.photoRecipe,
        signal,
      }));
      // Wait for the memory-paced worker job to complete (cancelling if HTTP client disconnects).
      ctx.req.on('close', () => {
        if (!ctx.res.writableEnded) jobQueue().cancel(queued.id);
      });
      const finalJob = await jobQueue().awaitDone(queued.id);
      if (finalJob.status !== 'done') {
        throw new Error(finalJob.error || `Worker job ${finalJob.status}.`);
      }
      return finalJob.result;
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
  });
}
