// HTTP routes for Rubicon Compute Link (Computer Link `cl` job offloading + same-Tailscale peer linking).
// Host-only for managing peers and launching outbound offloads; worker endpoint strictly sandboxed to temp dirs.
import fs from 'node:fs';
import path from 'node:path';
import {
  ComputeLinkManager,
  discoverPeers,
  executeWorkerPayload,
  type OffloadJob,
  type OffloadTransport,
  type RouteVia,
} from '../compute-link.ts';
import { HttpError, sendFile, sendJson, type Ctx, type Router } from '../http.ts';
import { markExternalToolActive } from '../idle.ts';
import { estimateWorkloadProfile, JobQueue, type JobPriority, type JobQueueStatus, type JobStatus } from '../job-queue.ts';
import {
  artifactInfoForFile,
  jobRecordToLiveJob,
  liveJobsDirFor,
  makeFileArtifact,
  readExternalLiveJobs,
  sanitizeLiveJobForHttp,
  type LiveJobArtifact,
  type LiveJobRecord,
  type LiveJobReporter,
} from '../live-jobs.ts';
import type { PhotoEditRecipe } from '../photo-edit.ts';
import { resolveRealPath } from '../storage.ts';
import { evalBobPipe, Studio3DStore } from '../studio3d/engine.ts';
import { compileSceneToPipe } from '../studio3d/scene.ts';
import { requireLocal, route, type Deps } from './helpers.ts';

export interface ComputeLiveHooks {
  studioLive?: LiveJobReporter;
  setStudioLiveListener?: (fn: () => void) => void;
  /** Takes the function that sends build jobs on another route's open event stream (GET /api/events). */
  setJobsStream?: (fn: (ctx: Ctx) => void) => void;
}

function offloadToLiveJob(job: OffloadJob): LiveJobRecord {
  const mappedStatus: JobStatus = job.status === 'uploading' || job.status === 'downloading' ? 'running' : job.status;
  const lastLog = job.log?.length ? job.log[job.log.length - 1] : undefined;
  const artifacts: LiveJobArtifact[] = (job.outputs ?? []).map((o) => ({
    id: `off_${Buffer.from(o.name).toString('base64url').slice(0, 16)}`,
    name: o.name,
    kind: o.mimeType.startsWith('image/') ? 'image' : o.name.toLowerCase().endsWith('.glb') ? 'model' : 'file',
    url: o.url,
    mimeType: o.mimeType,
    bytes: o.bytes,
  }));
  return {
    id: job.id,
    label: `${job.kind} → ${job.peerName}`,
    kind: job.kind,
    source: 'offload',
    lane: 'offload',
    device: job.peerName,
    priority: 'normal',
    status: mappedStatus,
    estimatedMemMb: 64,
    createdAt: job.startedAt,
    startedAt: job.startedAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.elapsedMs !== undefined ? { elapsedMs: job.elapsedMs } : {}),
    ...(mappedStatus === 'running' ? { progress: job.status === 'uploading' ? 'Uploading…' : job.status === 'downloading' ? 'Downloading…' : lastLog } : {}),
    ...(job.summary ? { summary: job.summary } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(mappedStatus === 'running' || mappedStatus === 'queued' ? { cancellable: true } : {}),
    ...(artifacts.length ? { artifacts } : {}),
  };
}

/** How often open streams look for changed jobs. Most changes also announce themselves, and are sent sooner. */
const JOBS_CHECK_MS = 1500;
/** With nothing changed, the jobs are still sent every tenth check (15 s), so the memory reading stays fresh. */
const JOBS_REFRESH_MS = 9.5 * JOBS_CHECK_MS;

export function registerComputeRoutes(r: Router, d: Deps, liveHooks?: ComputeLiveHooks) {
  let mgrInstance: ComputeLinkManager | null = null;
  const compute = () => {
    if (!mgrInstance) mgrInstance = new ComputeLinkManager(d.store.dataDir, { onJobChange: () => scheduleBroadcast() });
    return mgrInstance;
  };
  let queueInstance: JobQueue | null = null;
  const jobQueue = () => {
    if (!queueInstance) {
      queueInstance = new JobQueue({
        stateFile: path.join(d.store.dataDir, 'compute', 'queue.json'),
        onActivity: () => { void markExternalToolActive(); },
        onChange: () => scheduleBroadcast(),
      });
    }
    return queueInstance;
  };

  /** Map of jobId -> (artifactId -> absolute file path) populated whenever unified jobs are built. */
  const artifactIndex = new Map<string, Map<string, string>>();
  /** Offload job IDs already wrapped inside a JobQueue entry (so we don't duplicate them). */
  const wrappedOffloadIds = new Set<string>();

  /** Open local SSE streams that get live build & queue updates: /api/jobs/events, and /api/events from this computer. */
  const sseClients = new Map<Ctx, { state: string; at: number }>(); // What each was last sent, and when.
  let liveDirWatcher: fs.FSWatcher | null = null;
  let ssePollTimer: NodeJS.Timeout | null = null;
  let broadcastTimer: NodeJS.Timeout | null = null;

  function buildUnifiedStatus(filter?: { status?: JobStatus; limit?: number }): JobQueueStatus & { jobs: LiveJobRecord[] } {
    const base = jobQueue().status({ limit: 0 });
    const all = new Map<string, LiveJobRecord>();

    for (const rec of jobQueue().list({ limit: 100 })) {
      const live = jobRecordToLiveJob(rec, 'server', {
        cancellable: rec.status === 'running' || rec.status === 'queued',
      });
      all.set(live.id, live);
    }

    for (const rec of liveHooks?.studioLive?.list() ?? []) {
      if (!all.has(rec.id)) all.set(rec.id, rec);
    }

    if (mgrInstance) {
      for (const off of mgrInstance.listJobs()) {
        if (wrappedOffloadIds.has(off.id)) continue;
        if (!all.has(off.id)) all.set(off.id, offloadToLiveJob(off));
      }
    }

    if (d.store?.dataDir) {
      for (const ext of readExternalLiveJobs(liveJobsDirFor(d.store.dataDir))) {
        if (!all.has(ext.id)) all.set(ext.id, ext);
      }
    }

    const active = {
      total: 0,
      localLight: 0,
      localHeavy: 0,
      offload: 0,
      byDevice: {} as Record<string, number>,
      committedLocalMb: 0,
    };
    let queued = 0;

    const sanitized: LiveJobRecord[] = [];
    const nextArtifactIndex = new Map<string, Map<string, string>>();

    for (const job of all.values()) {
      if (job.status === 'running') {
        active.total++;
        if (job.lane === 'local_light') {
          active.localLight++;
          active.committedLocalMb += job.estimatedMemMb;
        } else if (job.lane === 'local_heavy') {
          active.localHeavy++;
          active.committedLocalMb += job.estimatedMemMb;
        } else {
          active.offload++;
          const dev = job.device || 'default';
          active.byDevice[dev] = (active.byDevice[dev] ?? 0) + 1;
        }
      } else if (job.status === 'queued') {
        queued++;
      }

      const { publicJob, artifactPaths } = sanitizeLiveJobForHttp(job);
      if (artifactPaths.size) nextArtifactIndex.set(job.id, artifactPaths);
      sanitized.push(publicJob);
    }

    artifactIndex.clear();
    for (const [k, v] of nextArtifactIndex) artifactIndex.set(k, v);

    sanitized.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    let filtered = sanitized;
    if (filter?.status) filtered = filtered.filter((j) => j.status === filter.status);
    if (filter?.limit !== undefined && filter.limit >= 0) filtered = filtered.slice(0, filter.limit);

    return {
      memory: base.memory,
      limits: base.limits,
      active,
      queued,
      underMemoryPressure: base.underMemoryPressure,
      jobs: filtered,
    };
  }

  /**
   * The jobs now. `state` tells whether anything changed: it leaves out the memory reading, which always does.
   * `frame` is the `jobs` event. It has no id: on /api/events, ids say how much watch state a client has seen.
   */
  function jobsNow() {
    const snap = buildUnifiedStatus({ limit: 80 });
    let frame = '';
    return {
      state: JSON.stringify({ ...snap, memory: undefined }),
      at: performance.now(),
      frame: () => (frame ||= `event: jobs\ndata: ${JSON.stringify(snap)}\n\n`),
    };
  }

  /** Sends build jobs on an open stream, now and as they change, until it closes. Callers check it is a local one. */
  function addJobsClient(ctx: Ctx) {
    const { state, at, frame } = jobsNow();
    sseClients.set(ctx, { state, at });
    startWatchers();
    ctx.res.on('close', () => {
      sseClients.delete(ctx);
      if (!sseClients.size) stopWatchers();
    });
    ctx.res.write(frame());
  }

  function pushSnapshotNow() {
    if (!sseClients.size) return;
    const { state, at, frame } = jobsNow();
    for (const [ctx, sent] of sseClients) {
      if (ctx.res.destroyed) {
        sseClients.delete(ctx);
        continue;
      }
      if (sent.state === state && at - sent.at < JOBS_REFRESH_MS) continue;
      if (ctx.res.writableLength > (1 << 20)) {
        ctx.res.destroy();
        sseClients.delete(ctx);
      } else {
        ctx.res.write(frame());
        sseClients.set(ctx, { state, at });
      }
    }
    if (!sseClients.size) stopWatchers();
  }

  function scheduleBroadcast() {
    if (!sseClients.size || broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      pushSnapshotNow();
    }, 60);
    broadcastTimer.unref();
  }

  function startWatchers() {
    if (d.store?.dataDir && !liveDirWatcher) {
      try {
        const dir = liveJobsDirFor(d.store.dataDir);
        fs.mkdirSync(dir, { recursive: true });
        liveDirWatcher = fs.watch(dir, () => scheduleBroadcast());
        liveDirWatcher.on('error', () => {
          liveDirWatcher?.close();
          liveDirWatcher = null;
        });
      } catch {
        // Fallback poll timer below still keeps clients updated.
      }
    }
    if (!ssePollTimer) {
      ssePollTimer = setInterval(() => {
        if (!sseClients.size) return stopWatchers();
        pushSnapshotNow();
      }, JOBS_CHECK_MS);
      ssePollTimer.unref();
    }
  }

  function stopWatchers() {
    if (broadcastTimer) { clearTimeout(broadcastTimer); broadcastTimer = null; }
    if (liveDirWatcher) { try { liveDirWatcher.close(); } catch {} liveDirWatcher = null; }
    if (ssePollTimer) { clearInterval(ssePollTimer); ssePollTimer = null; }
  }

  liveHooks?.setStudioLiveListener?.(() => scheduleBroadcast());
  liveHooks?.setJobsStream?.(addJobsClient);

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
    const st = buildUnifiedStatus({ status: validStatus, limit });
    return ctx.local ? st : { ...st, jobs: [] };
  });

  /**
   * Live SSE stream pushing active/queued/recent build jobs (server queue, 3D Studio, offload, MCP, CLI).
   * Rubicon's own pages get the same events on /api/events; this is for other callers and pages loaded before that.
   */
  r.add('GET', '/api/jobs/events', (ctx) => {
    requireLocal(ctx, 'Live build job updates are only available from this computer.');
    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (ctx.req.method === 'HEAD') {
      ctx.res.end();
      return null;
    }
    ctx.keepOpen();
    const heartbeat = setInterval(() => ctx.res.write(': ping\n\n'), 25_000).unref();
    ctx.res.on('close', () => clearInterval(heartbeat));
    ctx.res.on('error', () => ctx.res.destroy());
    ctx.res.write('retry: 3000\n');
    addJobsClient(ctx);
    return null;
  });

  r.add('GET', '/api/jobs/:id', (ctx) => {
    requireLocal(ctx, 'Job queue details are only available from this computer.');
    const queueJob = jobQueue().get(ctx.params.id);
    if (queueJob) {
      const live = jobRecordToLiveJob(queueJob, 'server', {
        cancellable: queueJob.status === 'running' || queueJob.status === 'queued',
      });
      const { publicJob, artifactPaths } = sanitizeLiveJobForHttp(live);
      if (artifactPaths.size) artifactIndex.set(live.id, artifactPaths);
      return { job: publicJob };
    }
    const found = buildUnifiedStatus({ limit: 200 }).jobs.find((j) => j.id === ctx.params.id);
    if (!found) throw new HttpError(404, 'Queued job not found.');
    return { job: found };
  });

  /** Serve a previewable artifact (.glb, .png, .gif, .jpg, .webp, .stl, .obj) produced by a live build job. */
  r.add('GET', '/api/jobs/:id/artifacts/:artifactId', async (ctx) => {
    requireLocal(ctx, 'Job artifacts are only available from this computer.');
    let jobArts = artifactIndex.get(ctx.params.id);
    if (!jobArts?.has(ctx.params.artifactId)) {
      buildUnifiedStatus({ limit: 200 });
      jobArts = artifactIndex.get(ctx.params.id);
    }
    const filePath = jobArts?.get(ctx.params.artifactId);
    if (!filePath) throw new HttpError(404, 'Artifact not found.');
    const info = artifactInfoForFile(filePath);
    if (!info) throw new HttpError(404, 'Artifact not found.');
    const abs = path.resolve(filePath);
    const real = await resolveRealPath(abs);
    if (d.locks.hidden(abs) || (real !== abs && d.locks.hidden(real))) {
      throw new HttpError(404, 'Artifact not found.');
    }
    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) {
      throw new HttpError(404, 'Artifact not found.');
    }
    sendFile(ctx.req, ctx.res, abs, { type: info.mimeType, cache: 'private, no-cache' });
    return null;
  });

  r.add('POST', '/api/jobs/:id/cancel', (ctx) => {
    requireLocal(ctx, 'Cancelling queued jobs is only allowed from this computer.');
    let cancelled = jobQueue().cancel(ctx.params.id);
    let job: unknown = jobQueue().get(ctx.params.id) ?? null;
    if (!cancelled && !job && mgrInstance) {
      cancelled = mgrInstance.cancelJob(ctx.params.id);
      const off = mgrInstance.getJob(ctx.params.id);
      if (off) job = offloadToLiveJob(off);
    }
    scheduleBroadcast();
    return { ok: true, cancelled, job };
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
      }, async (signal, jobCtx) => {
        jobCtx.setProgress(body.renderPath ? 'Rendering with Bob…' : 'Building 3D geometry…');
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
        const candidateFiles = [...res.written, body.outGlb, body.outStl, body.outObj, body.renderPath]
          .filter((f): f is string => typeof f === 'string' && Boolean(f.trim()));
        const seenFiles = new Set<string>();
        const artifacts: LiveJobArtifact[] = [];
        for (const f of candidateFiles) {
          const abs = path.resolve(f);
          if (seenFiles.has(abs)) continue;
          const art = makeFileArtifact(abs);
          if (art) {
            seenFiles.add(abs);
            artifacts.push(art);
          }
        }
        if (artifacts.length) jobCtx.updateMeta({ artifacts });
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
      }, async (_signal, jobCtx) => {
        const off = await compute().runJob({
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
        });
        wrappedOffloadIds.add(off.id);
        const artifacts: LiveJobArtifact[] = (off.outputs ?? []).map((o) => ({
          id: `off_${Buffer.from(o.name).toString('base64url').slice(0, 16)}`,
          name: o.name,
          kind: o.mimeType.startsWith('image/') ? 'image' : o.name.toLowerCase().endsWith('.glb') ? 'model' : 'file',
          url: o.url,
          mimeType: o.mimeType,
          bytes: o.bytes,
        }));
        jobCtx.updateMeta({
          ...(off.summary ? { summary: off.summary } : {}),
          ...(artifacts.length ? { artifacts } : {}),
        });
        return off;
      });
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
