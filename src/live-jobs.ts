// Cross-process live-build job registry so the Rubicon GUI can show active and recent 3D/photo/offload
// builds in real time whether they started in the HTTP server, MCP (`node src/mcp.ts`), or CLI (`studio3d`).
// Writes atomic per-process JSON snapshots into `<dataDir>/compute/live-jobs/` and cleans up dead/old entries.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JobLane, JobPriority, JobRecord, JobStatus } from './job-queue.ts';

export type LiveJobSource = 'server' | 'mcp' | 'cli' | 'studio3d' | 'offload';

export interface LiveJobPart {
  name: string;
  status: 'built' | 'unchanged' | 'failed' | 'cancelled';
  triangles?: number;
  closed?: boolean;
  ms?: number;
  error?: string;
  /** Local file path on disk (stripped before sending over HTTP; served via safe artifact URL). */
  file?: string;
  artifactId?: string;
}

export interface LiveJobArtifact {
  id: string;
  name: string;
  kind: 'model' | 'image' | 'file';
  /** Local file path on disk (never exposed directly over HTTP). */
  path?: string;
  /** Safe HTTP URL populated by the server when returning job records to the local GUI. */
  url?: string;
  mimeType: string;
  bytes?: number;
  updatedAt?: string;
}

export interface LiveJobRecord {
  id: string;
  label: string;
  kind: string;
  source: LiveJobSource;
  pid?: number;
  lane: JobLane;
  device?: string;
  priority: JobPriority;
  status: JobStatus;
  estimatedMemMb: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  waitReason?: string;
  progress?: string;
  progressDone?: number;
  progressTotal?: number;
  currentStep?: string;
  summary?: string;
  error?: string;
  cancellable?: boolean;
  parts?: LiveJobPart[];
  artifacts?: LiveJobArtifact[];
  meta?: Record<string, unknown>;
}

interface ProcessSnapshot {
  version: 1;
  pid: number;
  source: LiveJobSource;
  updatedAt: string;
  jobs: LiveJobRecord[];
}

const PREVIEW_EXTS: Record<string, { kind: LiveJobArtifact['kind']; mimeType: string }> = {
  '.glb': { kind: 'model', mimeType: 'model/gltf-binary' },
  '.stl': { kind: 'file', mimeType: 'model/stl' },
  '.obj': { kind: 'file', mimeType: 'text/plain; charset=utf-8' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
};

const MAX_JOBS_PER_PROCESS = 40;
const STALE_FINISHED_TTL_MS = 30 * 60_000;
const STALE_DEAD_FILE_TTL_MS = 30 * 60_000;

export function liveJobsDirFor(dataDir: string): string {
  return path.join(dataDir, 'compute', 'live-jobs');
}

export function artifactInfoForFile(filePath: string): { kind: LiveJobArtifact['kind']; mimeType: string } | null {
  const ext = path.extname(filePath).toLowerCase();
  return PREVIEW_EXTS[ext] ?? null;
}

export function makeFileArtifact(filePath: string, customName?: string): LiveJobArtifact | null {
  if (!filePath || typeof filePath !== 'string') return null;
  const abs = path.resolve(filePath);
  const info = artifactInfoForFile(abs);
  if (!info) return null;
  let bytes: number | undefined;
  let updatedAt: string | undefined;
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    bytes = st.size;
    updatedAt = st.mtime.toISOString();
  } catch {
    return null;
  }
  const base = customName?.trim() || path.basename(abs);
  const id = `art_${Buffer.from(abs).toString('base64url').slice(-18)}`;
  return {
    id,
    name: base,
    kind: info.kind,
    path: abs,
    mimeType: info.mimeType,
    bytes,
    updatedAt,
  };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists but belongs to another user/privilege level.
    return code === 'EPERM';
  }
}

function cloneLiveJob(job: LiveJobRecord): LiveJobRecord {
  return {
    ...job,
    ...(job.parts ? { parts: job.parts.map((p) => ({ ...p })) } : {}),
    ...(job.artifacts ? { artifacts: job.artifacts.map((a) => ({ ...a })) } : {}),
    ...(job.meta ? { meta: { ...job.meta } } : {}),
  };
}

function extractLiveMeta(record: JobRecord): Pick<LiveJobRecord, 'progressDone' | 'progressTotal' | 'currentStep' | 'parts' | 'artifacts' | 'summary'> {
  const meta = record.meta;
  if (!meta) return {};
  const out: Pick<LiveJobRecord, 'progressDone' | 'progressTotal' | 'currentStep' | 'parts' | 'artifacts' | 'summary'> = {};
  if (typeof meta.progressDone === 'number') out.progressDone = meta.progressDone;
  if (typeof meta.progressTotal === 'number') out.progressTotal = meta.progressTotal;
  if (typeof meta.currentStep === 'string') out.currentStep = meta.currentStep;
  if (typeof meta.summary === 'string') out.summary = meta.summary;
  if (Array.isArray(meta.parts)) out.parts = (meta.parts as LiveJobPart[]).map((p) => ({ ...p }));
  if (Array.isArray(meta.artifacts)) out.artifacts = (meta.artifacts as LiveJobArtifact[]).map((a) => ({ ...a }));
  return out;
}

export function jobRecordToLiveJob(
  record: JobRecord,
  source: LiveJobSource,
  opts: { pid?: number; cancellable?: boolean } = {},
): LiveJobRecord {
  const extra = extractLiveMeta(record);
  return {
    id: record.id,
    label: record.label,
    kind: record.kind,
    source,
    ...(opts.pid ? { pid: opts.pid } : {}),
    lane: record.lane,
    ...(record.device ? { device: record.device } : {}),
    priority: record.priority,
    status: record.status,
    estimatedMemMb: record.estimatedMemMb,
    createdAt: record.createdAt,
    ...(record.startedAt ? { startedAt: record.startedAt } : {}),
    ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record.elapsedMs !== undefined ? { elapsedMs: record.elapsedMs } : {}),
    ...(record.waitReason ? { waitReason: record.waitReason } : {}),
    ...(record.progress ? { progress: record.progress } : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(opts.cancellable ? { cancellable: true } : {}),
    ...extra,
  };
}

/**
 * Per-process live-job publisher used by MCP (`src/mcp.ts`) and CLI (`src/studio3d/cli.ts`),
 * writing atomic JSON snapshots to `<dataDir>/compute/live-jobs/`.
 */
export class LiveJobReporter {
  private readonly dir?: string;
  private readonly file?: string;
  private readonly source: LiveJobSource;
  private readonly directJobs = new Map<string, LiveJobRecord>();
  private queueJobs: LiveJobRecord[] = [];
  private readonly onChange?: () => void;
  private closed = false;

  constructor(opts: { dir?: string; source: LiveJobSource; onChange?: () => void }) {
    this.source = opts.source;
    this.dir = opts.dir;
    this.onChange = opts.onChange;
    if (opts.dir) {
      const nonce = randomBytes(3).toString('hex');
      this.file = path.join(opts.dir, `${opts.source}-${process.pid}-${nonce}.json`);
    }
  }

  startJob(input: {
    id?: string;
    kind: string;
    label: string;
    lane?: JobLane;
    device?: string;
    priority?: JobPriority;
    estimatedMemMb?: number;
    progress?: string;
    progressDone?: number;
    progressTotal?: number;
    currentStep?: string;
  }): LiveJobRecord {
    const id = input.id || `live_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const rec: LiveJobRecord = {
      id,
      label: input.label.trim() || input.kind,
      kind: input.kind,
      source: this.source,
      pid: process.pid,
      lane: input.lane ?? 'local_heavy',
      ...(input.device ? { device: input.device } : {}),
      priority: input.priority ?? 'normal',
      status: 'running',
      estimatedMemMb: input.estimatedMemMb ?? 256,
      createdAt: now,
      startedAt: now,
      ...(input.progress ? { progress: input.progress } : {}),
      ...(input.progressDone !== undefined ? { progressDone: input.progressDone } : {}),
      ...(input.progressTotal !== undefined ? { progressTotal: input.progressTotal } : {}),
      ...(input.currentStep ? { currentStep: input.currentStep } : {}),
    };
    this.directJobs.set(id, rec);
    this.pruneDirect();
    this.flush();
    return cloneLiveJob(rec);
  }

  updateJob(id: string, patch: Partial<Omit<LiveJobRecord, 'id' | 'source' | 'createdAt'>>) {
    const rec = this.directJobs.get(id);
    if (!rec) return;
    Object.assign(rec, patch);
    if (patch.parts) rec.parts = patch.parts.map((p) => ({ ...p }));
    if (patch.artifacts) rec.artifacts = patch.artifacts.map((a) => ({ ...a }));
    this.flush();
  }

  addArtifact(id: string, filePath: string, customName?: string): LiveJobArtifact | null {
    const rec = this.directJobs.get(id);
    if (!rec) return null;
    const art = makeFileArtifact(filePath, customName);
    if (!art) return null;
    rec.artifacts ??= [];
    const idx = rec.artifacts.findIndex((a) => a.path === art.path);
    if (idx >= 0) rec.artifacts[idx] = art;
    else rec.artifacts.push(art);
    this.flush();
    return { ...art };
  }

  addPart(id: string, part: LiveJobPart, done: number, total: number) {
    const rec = this.directJobs.get(id);
    if (!rec) return;
    rec.parts ??= [];
    let artifactId: string | undefined;
    if (part.file) {
      const art = makeFileArtifact(part.file, `${part.name}${path.extname(part.file)}`);
      if (art) {
        artifactId = art.id;
        rec.artifacts ??= [];
        const aIdx = rec.artifacts.findIndex((a) => a.path === art.path);
        if (aIdx >= 0) rec.artifacts[aIdx] = art;
        else rec.artifacts.push(art);
      }
    }
    const entry: LiveJobPart = { ...part, ...(artifactId ? { artifactId } : {}) };
    const idx = rec.parts.findIndex((p) => p.name === part.name);
    if (idx >= 0) rec.parts[idx] = entry;
    else rec.parts.push(entry);
    rec.progressDone = done;
    rec.progressTotal = total;
    rec.currentStep = part.name;
    rec.progress = `${done}/${total} parts · ${part.name}`;
    this.flush();
  }

  finishJob(
    id: string,
    status: 'done' | 'failed' | 'cancelled',
    extra: { elapsedMs?: number; error?: string; summary?: string; artifacts?: LiveJobArtifact[] } = {},
  ) {
    const rec = this.directJobs.get(id);
    if (!rec) return;
    rec.status = status;
    rec.finishedAt = new Date().toISOString();
    rec.waitReason = undefined;
    if (extra.elapsedMs !== undefined) {
      rec.elapsedMs = Math.round(extra.elapsedMs);
    } else if (rec.startedAt) {
      rec.elapsedMs = Math.max(0, Date.now() - Date.parse(rec.startedAt));
    }
    if (extra.error) rec.error = extra.error;
    if (extra.summary) rec.summary = extra.summary;
    if (extra.artifacts?.length) {
      rec.artifacts ??= [];
      for (const art of extra.artifacts) {
        const idx = rec.artifacts.findIndex((a) => a.path && a.path === art.path);
        if (idx >= 0) rec.artifacts[idx] = { ...art };
        else rec.artifacts.push({ ...art });
      }
    }
    this.pruneDirect();
    this.flush();
  }

  syncQueue(records: JobRecord[]) {
    this.queueJobs = records.slice(0, MAX_JOBS_PER_PROCESS).map((r) =>
      jobRecordToLiveJob(r, this.source, { pid: process.pid }),
    );
    this.flush();
  }

  list(): LiveJobRecord[] {
    const merged = new Map<string, LiveJobRecord>();
    for (const q of this.queueJobs) merged.set(q.id, cloneLiveJob(q));
    for (const d of this.directJobs.values()) merged.set(d.id, cloneLiveJob(d));
    return [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, MAX_JOBS_PER_PROCESS);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const now = new Date().toISOString();
    for (const rec of this.directJobs.values()) {
      if (rec.status === 'running' || rec.status === 'queued') {
        rec.status = 'cancelled';
        rec.finishedAt = now;
        rec.error = rec.error || 'Process closed.';
      }
    }
    for (const rec of this.queueJobs) {
      if (rec.status === 'running' || rec.status === 'queued') {
        rec.status = 'cancelled';
        rec.finishedAt = now;
        rec.error = rec.error || 'Process closed.';
      }
    }
    this.flush(true);
  }

  private pruneDirect() {
    if (this.directJobs.size <= MAX_JOBS_PER_PROCESS) return;
    const settled = [...this.directJobs.values()]
      .filter((j) => j.status !== 'running' && j.status !== 'queued')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (this.directJobs.size > MAX_JOBS_PER_PROCESS && settled.length) {
      const oldest = settled.shift();
      if (oldest) this.directJobs.delete(oldest.id);
    }
  }

  private flush(allowWhenClosed = false) {
    if (this.closed && !allowWhenClosed) return;
    this.onChange?.();
    if (!this.dir || !this.file) return;
    const jobs = this.list();
    try {
      if (!jobs.length) {
        if (fs.existsSync(this.file)) fs.rmSync(this.file, { force: true });
        return;
      }
      fs.mkdirSync(this.dir, { recursive: true });
      const snap: ProcessSnapshot = {
        version: 1,
        pid: process.pid,
        source: this.source,
        updatedAt: new Date().toISOString(),
        jobs,
      };
      const tmp = `${this.file}.${randomBytes(3).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snap) + '\n', 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      // Best-effort live telemetry: never break an actual build or tool call.
    }
  }
}

/**
 * Reads external live-job files from `<dataDir>/compute/live-jobs/`, detects exited PIDs,
 * prunes stale files, and supports directory watching for SSE push.
 */
export function readExternalLiveJobs(
  dir: string,
  opts: {
    nowMs?: number;
    isAlive?: (pid: number) => boolean;
    pruneStale?: boolean;
  } = {},
): LiveJobRecord[] {
  if (!fs.existsSync(dir)) return [];
  const now = opts.nowMs ?? Date.now();
  const aliveCheck = opts.isAlive ?? isProcessAlive;
  const pruneStale = opts.pruneStale !== false;
  const pidCache = new Map<number, boolean>();
  const checkPid = (pid: number) => {
    let hit = pidCache.get(pid);
    if (hit === undefined) {
      hit = aliveCheck(pid);
      pidCache.set(pid, hit);
    }
    return hit;
  };

  const out: LiveJobRecord[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }

  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const snap = JSON.parse(raw) as Partial<ProcessSnapshot>;
      if (snap.version !== 1 || !Array.isArray(snap.jobs)) continue;
      const pid = typeof snap.pid === 'number' ? snap.pid : 0;
      const alive = pid > 0 ? checkPid(pid) : false;
      const updatedMs = typeof snap.updatedAt === 'string' ? Date.parse(snap.updatedAt) : NaN;
      const ageMs = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : STALE_DEAD_FILE_TTL_MS + 1;

      if (!alive && ageMs > STALE_DEAD_FILE_TTL_MS) {
        if (pruneStale) fs.rmSync(file, { force: true });
        continue;
      }

      for (const rawJob of snap.jobs) {
        if (!rawJob || typeof rawJob !== 'object' || typeof rawJob.id !== 'string') continue;
        const job = cloneLiveJob(rawJob as LiveJobRecord);
        job.pid = job.pid ?? (pid || undefined);
        job.source = job.source ?? (snap.source || 'mcp');

        if (!alive && (job.status === 'running' || job.status === 'queued')) {
          job.status = 'failed';
          job.waitReason = undefined;
          job.finishedAt = job.finishedAt ?? snap.updatedAt ?? new Date(now).toISOString();
          job.error = job.error || 'Process exited before job finished.';
        }

        // Skip very old finished jobs so the live board stays crisp.
        if (job.status !== 'running' && job.status !== 'queued') {
          const refMs = Date.parse(job.finishedAt ?? job.createdAt);
          if (Number.isFinite(refMs) && now - refMs > STALE_FINISHED_TTL_MS) continue;
        }
        out.push(job);
      }
    } catch {
      // Ignore half-written or corrupt external files.
    }
  }
  return out;
}

/**
 * Strip raw disk paths from a job record and replace each artifact with a safe local HTTP URL.
 * Also returns a map of artifactId -> absolute path for server-side file serving.
 */
export function sanitizeLiveJobForHttp(job: LiveJobRecord): {
  publicJob: LiveJobRecord;
  artifactPaths: Map<string, string>;
} {
  const artifactPaths = new Map<string, string>();
  const publicJob = cloneLiveJob(job);

  if (publicJob.artifacts?.length) {
    publicJob.artifacts = publicJob.artifacts.map((art) => {
      const next: LiveJobArtifact = {
        id: art.id,
        name: art.name,
        kind: art.kind,
        mimeType: art.mimeType,
        ...(art.bytes !== undefined ? { bytes: art.bytes } : {}),
        ...(art.updatedAt ? { updatedAt: art.updatedAt } : {}),
      };
      if (art.url) {
        next.url = art.url;
      } else if (art.path) {
        artifactPaths.set(art.id, path.resolve(art.path));
        next.url = `/api/jobs/${encodeURIComponent(job.id)}/artifacts/${encodeURIComponent(art.id)}`;
      }
      return next;
    });
  }

  if (publicJob.parts?.length) {
    publicJob.parts = publicJob.parts.map((p) => {
      const { file: _omit, ...rest } = p;
      return rest;
    });
  }

  return { publicJob, artifactPaths };
}
