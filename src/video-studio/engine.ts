// Native Rubicon Video Studio Backend Engine (OpenCutStudio rebuilt natively in Node 24 TypeScript).
// Owns multi-project persistence, undo/redo history, .ocut project files, media probing & waveforms,
// LUFS audio loudness analysis, non-destructive audio editing, and FFmpeg multi-track export (with NVENC/CPU fallback).
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBinary } from '../ffmpeg.ts';
import {
  applyVideoOperation,
  clamp,
  createEmptyProject,
  EXPORT_PRESETS,
  exportDimensions,
  projectDuration,
  uid,
  type ExportPreset,
  type VideoExportOptions,
  type VideoMedia,
  type VideoOperation,
  type VideoProject,
} from './model.ts';

export interface VideoProjectSummary {
  id: string;
  name: string;
  revision: number;
  duration: number;
  mediaCount: number;
  clipCount: number;
  width: number;
  height: number;
  aspectRatio: string;
  updatedAt: string;
}

export interface VideoExportJob {
  id: string;
  projectId: string;
  filename: string;
  preset: ExportPreset;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  progress: number;
  url?: string;
  downloadUrl?: string;
  bytes?: number;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface AudioLevelEntry {
  clipId: string;
  name: string;
  lufs: number | null;
  truePeakDb: number | null;
  volume: number;
}

export interface AudioAnalysisResult {
  projectId: string;
  timelineLufs: number | null;
  clips: AudioLevelEntry[];
}

export interface AudioEditOptions {
  mediaId: string;
  start?: number;
  end?: number;
  gainDb?: number;
  speed?: number;
  pan?: number;
  fadeIn?: number;
  fadeOut?: number;
  noiseReduction?: boolean;
  format?: 'wav' | 'mp3' | 'flac';
}

interface HistoryEntry {
  undo: VideoProject[];
  redo: VideoProject[];
}

function spawnBin(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; onChild?: (c: ChildProcess) => void; onStderr?: (line: string) => void } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    opts.onChild?.(child);
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          killed = true;
          try { child.kill('SIGKILL'); } catch {}
        }, opts.timeoutMs)
      : null;
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr += d;
      if (opts.onStderr) {
        for (const line of d.split(/\r?\n/)) if (line) opts.onStderr(line);
      }
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (killed) return reject(new Error(`${path.basename(bin)} timed out.`));
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function spawnBinBuffer(bin: string, args: string[], timeoutMs = 45_000): Promise<{ code: number; buf: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, buf: Buffer.concat(chunks) }); });
  });
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\r?\n/g, ' ');
}

function atempoFilters(speed: number): string[] {
  const filters: string[] = [];
  let s = clamp(speed, 0.25, 4);
  while (s > 2) {
    filters.push('atempo=2.0');
    s /= 2;
  }
  while (s < 0.5) {
    filters.push('atempo=0.5');
    s /= 0.5;
  }
  if (Math.abs(s - 1) > 0.005) filters.push(`atempo=${s.toFixed(4)}`);
  return filters;
}

export class VideoStudioEngine {
  readonly rootDir: string;
  private readonly projectsDir: string;
  private readonly ffmpegPathFn: () => string;
  private readonly ffprobePathFn: () => string;
  private readonly history = new Map<string, HistoryEntry>();
  private readonly jobs = new Map<string, { job: VideoExportJob; child: ChildProcess | null }>();
  private readonly listeners = new Set<(ev: { type: string; projectId?: string; revision?: number; job?: VideoExportJob }) => void>();

  constructor(dataDir: string, ffmpegPath: () => string = () => '', ffprobePath: () => string = () => '') {
    this.rootDir = path.join(dataDir, 'studio-video');
    this.projectsDir = path.join(this.rootDir, 'projects');
    this.ffmpegPathFn = ffmpegPath;
    this.ffprobePathFn = ffprobePath;
    fs.mkdirSync(this.projectsDir, { recursive: true });
  }

  ffmpegBin(): string {
    return resolveBinary(this.ffmpegPathFn(), 'ffmpeg') || '';
  }

  ffprobeBin(): string {
    return resolveBinary(this.ffprobePathFn(), 'ffprobe') || '';
  }

  status() {
    const ffmpeg = Boolean(this.ffmpegBin());
    const projects = this.listProjects();
    return {
      native: true,
      available: true,
      ffmpegAvailable: ffmpeg,
      projectCount: projects.length,
      exportPresets: Object.keys(EXPORT_PRESETS),
    };
  }

  subscribe(fn: (ev: { type: string; projectId?: string; revision?: number; job?: VideoExportJob }) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ev: { type: string; projectId?: string; revision?: number; job?: VideoExportJob }) {
    for (const fn of this.listeners) {
      try { fn(ev); } catch {}
    }
  }

  projectDir(projectId: string): string {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(projectId)) throw new Error('Invalid project ID.');
    return path.join(this.projectsDir, projectId);
  }

  private ensureDirs(projectId: string) {
    const dir = this.projectDir(projectId);
    for (const sub of ['media', 'thumbs', 'exports']) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    return dir;
  }

  private saveProject(project: VideoProject) {
    const dir = this.ensureDirs(project.id);
    const file = path.join(dir, 'project.json');
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(project, null, 2) + '\n');
    fs.renameSync(tmp, file);
  }

  listProjects(): VideoProjectSummary[] {
    if (!fs.existsSync(this.projectsDir)) return [];
    const out: VideoProjectSummary[] = [];
    for (const name of fs.readdirSync(this.projectsDir)) {
      const file = path.join(this.projectsDir, name, 'project.json');
      if (!fs.existsSync(file)) continue;
      try {
        const p = JSON.parse(fs.readFileSync(file, 'utf8')) as VideoProject;
        out.push({
          id: p.id,
          name: p.name,
          revision: p.revision ?? 0,
          duration: projectDuration(p),
          mediaCount: p.media?.length ?? 0,
          clipCount: p.clips?.length ?? 0,
          width: p.settings?.width ?? 1920,
          height: p.settings?.height ?? 1080,
          aspectRatio: p.settings?.aspectRatio ?? '16:9',
          updatedAt: p.updatedAt,
        });
      } catch {}
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getProject(projectId: string): VideoProject | null {
    try {
      const file = path.join(this.projectDir(projectId), 'project.json');
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8')) as VideoProject;
    } catch {
      return null;
    }
  }

  createProject(name = 'Untitled Project'): VideoProject {
    const project = createEmptyProject(name);
    this.saveProject(project);
    this.history.set(project.id, { undo: [], redo: [] });
    this.emit({ type: 'created', projectId: project.id, revision: project.revision });
    return project;
  }

  ensureDefaultProject(): VideoProject {
    const existing = this.listProjects();
    if (existing.length) {
      const p = this.getProject(existing[0].id);
      if (p) return p;
    }
    return this.createProject('My Video Project');
  }

  deleteProject(projectId: string): boolean {
    const dir = this.projectDir(projectId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    this.history.delete(projectId);
    this.emit({ type: 'deleted', projectId });
    return true;
  }

  historyState(projectId: string): { canUndo: boolean; canRedo: boolean } {
    const h = this.history.get(projectId);
    return { canUndo: Boolean(h?.undo.length), canRedo: Boolean(h?.redo.length) };
  }

  apply(projectId: string, op: VideoOperation, expectedRevision?: number): { project: VideoProject; canUndo: boolean; canRedo: boolean } {
    const cur = this.getProject(projectId);
    if (!cur) throw new Error('Video Studio project not found.');
    if (expectedRevision !== undefined && cur.revision !== expectedRevision) {
      throw new Error(`Revision conflict: expected ${expectedRevision}, current is ${cur.revision}.`);
    }
    const next = applyVideoOperation(cur, op);
    const hist = this.history.get(projectId) ?? { undo: [], redo: [] };
    hist.undo.push(cur);
    if (hist.undo.length > 60) hist.undo.shift();
    hist.redo = [];
    this.history.set(projectId, hist);
    this.saveProject(next);
    this.emit({ type: 'updated', projectId, revision: next.revision });
    return { project: next, ...this.historyState(projectId) };
  }

  undo(projectId: string): { project: VideoProject; canUndo: boolean; canRedo: boolean } {
    const cur = this.getProject(projectId);
    if (!cur) throw new Error('Video Studio project not found.');
    const hist = this.history.get(projectId);
    if (!hist?.undo.length) return { project: cur, ...this.historyState(projectId) };
    const prev = hist.undo.pop()!;
    hist.redo.push(cur);
    prev.revision = cur.revision + 1;
    prev.updatedAt = new Date().toISOString();
    this.saveProject(prev);
    this.emit({ type: 'updated', projectId, revision: prev.revision });
    return { project: prev, ...this.historyState(projectId) };
  }

  redo(projectId: string): { project: VideoProject; canUndo: boolean; canRedo: boolean } {
    const cur = this.getProject(projectId);
    if (!cur) throw new Error('Video Studio project not found.');
    const hist = this.history.get(projectId);
    if (!hist?.redo.length) return { project: cur, ...this.historyState(projectId) };
    const next = hist.redo.pop()!;
    hist.undo.push(cur);
    next.revision = cur.revision + 1;
    next.updatedAt = new Date().toISOString();
    this.saveProject(next);
    this.emit({ type: 'updated', projectId, revision: next.revision });
    return { project: next, ...this.historyState(projectId) };
  }

  importOcut(raw: unknown): VideoProject {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid .ocut project file.');
    const incoming = raw as Partial<VideoProject>;
    const base = createEmptyProject(typeof incoming.name === 'string' ? incoming.name : 'Imported Project');
    const merged: VideoProject = {
      ...base,
      ...(Array.isArray(incoming.tracks) && incoming.tracks.length ? { tracks: incoming.tracks } : {}),
      ...(Array.isArray(incoming.clips) ? { clips: incoming.clips } : {}),
      ...(Array.isArray(incoming.markers) ? { markers: incoming.markers } : {}),
      ...(incoming.settings ? { settings: { ...base.settings, ...incoming.settings } } : {}),
      updatedAt: new Date().toISOString(),
      revision: 0,
    };
    this.saveProject(merged);
    this.history.set(merged.id, { undo: [], redo: [] });
    return merged;
  }

  // ---------- Media Probing, Thumbnails, Waveforms & Import ----------

  private async probeMedia(filePath: string, originalName: string): Promise<{
    kind: 'video' | 'audio' | 'image';
    duration: number;
    width: number;
    height: number;
    hasAudio: boolean;
    codec?: string;
  }> {
    const ext = path.extname(originalName || filePath).toLowerCase();
    const isImageExt = /^\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/.test(ext);
    const isAudioExt = /^\.(mp3|wav|flac|ogg|m4a|aac|opus|wma)$/.test(ext);
    const ffprobe = this.ffprobeBin();
    if (!ffprobe) {
      return {
        kind: isImageExt ? 'image' : isAudioExt ? 'audio' : 'video',
        duration: isImageExt ? 5 : 10,
        width: isAudioExt ? 0 : 1920,
        height: isAudioExt ? 0 : 1080,
        hasAudio: !isImageExt,
      };
    }

    const res = await spawnBin(ffprobe, [
      '-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath,
    ]);
    if (res.code !== 0) {
      throw new Error(`Could not probe media file: ${res.stderr.trim() || 'unsupported format'}`);
    }
    const parsed = JSON.parse(res.stdout) as { streams?: any[]; format?: any };
    const streams = parsed.streams ?? [];
    const vStream = streams.find((s) => s.codec_type === 'video');
    const aStream = streams.find((s) => s.codec_type === 'audio');
    const formatDur = Number(parsed.format?.duration ?? vStream?.duration ?? aStream?.duration ?? 0);

    if (isImageExt || (vStream && !aStream && (!Number.isFinite(formatDur) || formatDur <= 0.1))) {
      return {
        kind: 'image',
        duration: 5,
        width: Number(vStream?.width || 1920),
        height: Number(vStream?.height || 1080),
        hasAudio: false,
        codec: vStream?.codec_name,
      };
    }
    if (!vStream && aStream) {
      return {
        kind: 'audio',
        duration: Math.max(0.2, Number.isFinite(formatDur) && formatDur > 0 ? formatDur : 10),
        width: 0,
        height: 0,
        hasAudio: true,
        codec: aStream.codec_name,
      };
    }
    return {
      kind: 'video',
      duration: Math.max(0.2, Number.isFinite(formatDur) && formatDur > 0 ? formatDur : 10),
      width: Number(vStream?.width || 1920),
      height: Number(vStream?.height || 1080),
      hasAudio: Boolean(aStream),
      codec: vStream?.codec_name,
    };
  }

  private async extractWaveform(filePath: string, bins = 120): Promise<number[]> {
    const ffmpeg = this.ffmpegBin();
    if (!ffmpeg) return [];
    try {
      const { code, buf } = await spawnBinBuffer(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-i', filePath,
        '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', '-',
      ], 25_000);
      if (code !== 0 || buf.length < 4) return [];
      const samples = Math.floor(buf.length / 2);
      const step = Math.max(1, Math.floor(samples / bins));
      const peaks: number[] = [];
      let maxPeak = 1;
      for (let i = 0; i < bins; i++) {
        const start = i * step;
        const end = Math.min(samples, start + step);
        let peak = 0;
        for (let s = start; s < end; s += Math.max(1, Math.floor((end - start) / 64))) {
          const v = Math.abs(buf.readInt16LE(s * 2));
          if (v > peak) peak = v;
        }
        if (peak > maxPeak) maxPeak = peak;
        peaks.push(peak);
      }
      return peaks.map((v) => Number((v / maxPeak).toFixed(3)));
    } catch {
      return [];
    }
  }

  private async generateThumb(filePath: string, destPath: string, kind: 'video' | 'image'): Promise<boolean> {
    const ffmpeg = this.ffmpegBin();
    if (!ffmpeg) return false;
    try {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        ...(kind === 'video' ? ['-ss', '0.5'] : []),
        '-i', filePath,
        '-vf', 'scale=320:-2',
        '-frames:v', '1', '-q:v', '5',
        destPath,
      ];
      const res = await spawnBin(ffmpeg, args, { timeoutMs: 15_000 });
      return res.code === 0 && fs.existsSync(destPath);
    } catch {
      return false;
    }
  }

  async importBuffer(projectId: string, originalName: string, buf: Buffer): Promise<{ project: VideoProject; media: VideoMedia }> {
    const project = this.getProject(projectId);
    if (!project) throw new Error('Video Studio project not found.');
    const dir = this.ensureDirs(projectId);
    const ext = (path.extname(originalName).toLowerCase() || '.mp4').replace(/[^a-z0-9.]/g, '');
    const id = uid('med');
    const filename = `${id}${ext}`;
    const dest = path.join(dir, 'media', filename);
    fs.writeFileSync(dest, buf);
    return this._registerImportedFile(project, id, filename, originalName, dest, buf.length);
  }

  async importLocalFile(projectId: string, sourcePath: string, displayName?: string): Promise<{ project: VideoProject; media: VideoMedia }> {
    const project = this.getProject(projectId);
    if (!project) throw new Error('Video Studio project not found.');
    const abs = path.resolve(sourcePath);
    const stat = fs.statSync(abs);
    const originalName = displayName || path.basename(abs);
    const ext = (path.extname(originalName).toLowerCase() || '.mp4').replace(/[^a-z0-9.]/g, '');
    const id = uid('med');
    const filename = `${id}${ext}`;
    const dir = this.ensureDirs(projectId);
    const dest = path.join(dir, 'media', filename);
    fs.copyFileSync(abs, dest);
    return this._registerImportedFile(project, id, filename, originalName, dest, stat.size);
  }

  private async _registerImportedFile(
    project: VideoProject,
    id: string,
    filename: string,
    originalName: string,
    dest: string,
    size: number,
  ): Promise<{ project: VideoProject; media: VideoMedia }> {
    const info = await this.probeMedia(dest, originalName);
    let thumbName: string | undefined;
    if (info.kind === 'video' || info.kind === 'image') {
      const tn = `${id}.jpg`;
      const ok = await this.generateThumb(dest, path.join(this.projectDir(project.id), 'thumbs', tn), info.kind);
      if (ok) thumbName = tn;
    }
    const waveform = info.hasAudio ? await this.extractWaveform(dest) : undefined;
    const media: VideoMedia = {
      id,
      name: path.basename(originalName, path.extname(originalName)).slice(0, 120) || originalName,
      kind: info.kind,
      file: filename,
      ...(thumbName ? { thumbnail: thumbName } : {}),
      ...(info.codec ? { codec: info.codec } : {}),
      duration: Number(info.duration.toFixed(3)),
      width: info.width,
      height: info.height,
      size,
      hasAudio: info.hasAudio,
      ...(waveform?.length ? { waveform } : {}),
    };
    const fresh = this.getProject(project.id) ?? project;
    fresh.media.push(media);
    fresh.revision++;
    fresh.updatedAt = new Date().toISOString();
    this.saveProject(fresh);
    this.emit({ type: 'updated', projectId: fresh.id, revision: fresh.revision });
    return { project: fresh, media };
  }

  mediaFilePath(projectId: string, filename: string): string | null {
    if (!/^[a-zA-Z0-9._-]{1,140}$/.test(filename)) return null;
    const full = path.join(this.projectDir(projectId), 'media', filename);
    return fs.existsSync(full) ? full : null;
  }

  thumbFilePath(projectId: string, filename: string): string | null {
    if (!/^[a-zA-Z0-9._-]{1,140}$/.test(filename)) return null;
    const full = path.join(this.projectDir(projectId), 'thumbs', filename);
    return fs.existsSync(full) ? full : null;
  }

  exportFilePath(projectId: string, filename: string): string | null {
    if (!/^[a-zA-Z0-9._-]{1,140}$/.test(filename)) return null;
    const full = path.join(this.projectDir(projectId), 'exports', filename);
    return fs.existsSync(full) ? full : null;
  }

  // ---------- Audio Loudness Analysis (LUFS / True Peak) ----------

  async analyzeAudio(projectId: string): Promise<AudioAnalysisResult> {
    const project = this.getProject(projectId);
    if (!project) throw new Error('Video Studio project not found.');
    const ffmpeg = this.ffmpegBin();
    if (!ffmpeg) throw new Error('ffmpeg is required for audio analysis.');

    const clips: AudioLevelEntry[] = [];
    const lufsValues: number[] = [];

    for (const clip of project.clips) {
      if (clip.muted || (clip.kind !== 'audio' && clip.kind !== 'video')) continue;
      const track = project.tracks.find((t) => t.id === clip.trackId);
      if (track?.muted) continue;
      const media = project.media.find((m) => m.id === clip.mediaId);
      if (!media?.hasAudio) continue;
      const file = this.mediaFilePath(projectId, media.file);
      if (!file) continue;

      const af = [
        `atrim=start=${clip.in.toFixed(3)}:end=${(clip.in + clip.duration * clip.speed).toFixed(3)}`,
        'asetpts=PTS-STARTPTS',
        ...atempoFilters(clip.speed),
        `volume=${clip.volume.toFixed(3)}`,
        'ebur128=peak=true',
      ].join(',');
      const res = await spawnBin(ffmpeg, [
        '-hide_banner', '-i', file, '-vn', '-af', af, '-f', 'null', '-',
      ], { timeoutMs: 30_000 });

      const iMatch = /Integrated loudness:\s*[\r\n]+\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i.exec(res.stderr);
      const pMatch = /True peak:\s*[\r\n]+\s*Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i.exec(res.stderr);
      const lufs = iMatch ? Number(iMatch[1]) : null;
      const truePeakDb = pMatch ? Number(pMatch[1]) : null;
      if (lufs !== null && Number.isFinite(lufs)) lufsValues.push(lufs);
      clips.push({ clipId: clip.id, name: clip.name, lufs, truePeakDb, volume: clip.volume });
    }

    const timelineLufs = lufsValues.length
      ? Number((lufsValues.reduce((a, b) => a + b, 0) / lufsValues.length).toFixed(1))
      : null;
    return { projectId, timelineLufs, clips };
  }

  // ---------- Non-Destructive Audio Editor ----------

  async editAudioMedia(projectId: string, opts: AudioEditOptions): Promise<{ project: VideoProject; media: VideoMedia }> {
    const project = this.getProject(projectId);
    if (!project) throw new Error('Video Studio project not found.');
    const srcMedia = project.media.find((m) => m.id === opts.mediaId);
    if (!srcMedia || !srcMedia.hasAudio) throw new Error('Source media with audio not found.');
    const srcPath = this.mediaFilePath(projectId, srcMedia.file);
    if (!srcPath) throw new Error('Source media file missing on disk.');
    const ffmpeg = this.ffmpegBin();
    if (!ffmpeg) throw new Error('ffmpeg is required for audio editing.');

    const fmt = opts.format === 'mp3' || opts.format === 'flac' ? opts.format : 'wav';
    const id = uid('med');
    const filename = `${id}.${fmt}`;
    const dest = path.join(this.ensureDirs(projectId), 'media', filename);

    const start = Math.max(0, opts.start ?? 0);
    const end = opts.end !== undefined && opts.end > start ? Math.min(srcMedia.duration, opts.end) : srcMedia.duration;
    const speed = clamp(opts.speed ?? 1, 0.25, 4);
    const outDur = Math.max(0.1, (end - start) / speed);
    const gainDb = clamp(opts.gainDb ?? 0, -60, 24);
    const pan = clamp(opts.pan ?? 0, -1, 1);
    const fadeIn = clamp(opts.fadeIn ?? 0, 0, outDur);
    const fadeOut = clamp(opts.fadeOut ?? 0, 0, outDur);

    const filters: string[] = [
      `atrim=start=${start.toFixed(3)}:end=${end.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
      ...atempoFilters(speed),
    ];
    if (opts.noiseReduction) filters.push('afftdn=nf=-25');
    if (Math.abs(gainDb) > 0.05) filters.push(`volume=${gainDb.toFixed(2)}dB`);
    if (Math.abs(pan) > 0.02) {
      const l = (1 - Math.max(0, pan)).toFixed(3);
      const r = (1 + Math.min(0, pan)).toFixed(3);
      filters.push(`pan=stereo|c0=${l}*c0|c1=${r}*c1`);
    }
    if (fadeIn > 0.02) filters.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
    if (fadeOut > 0.02) filters.push(`afade=t=out:st=${Math.max(0, outDur - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`);

    const codecArgs = fmt === 'mp3'
      ? ['-c:a', 'libmp3lame', '-b:a', '192k']
      : fmt === 'flac'
        ? ['-c:a', 'flac']
        : ['-c:a', 'pcm_s16le', '-ar', '48000'];

    const res = await spawnBin(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', srcPath,
      '-vn', '-af', filters.join(','),
      ...codecArgs,
      dest,
    ], { timeoutMs: 120_000 });
    if (res.code !== 0 || !fs.existsSync(dest)) {
      throw new Error(`Audio edit failed: ${res.stderr.trim() || 'ffmpeg error'}`);
    }
    const stat = fs.statSync(dest);
    return this._registerImportedFile(project, id, filename, `${srcMedia.name} (Edited).${fmt}`, dest, stat.size);
  }

  // ---------- FFmpeg Multi-Track Compositor & Exporter ----------

  listJobs(projectId?: string): VideoExportJob[] {
    const list = [...this.jobs.values()].map((j) => j.job);
    return (projectId ? list.filter((j) => j.projectId === projectId) : list)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getJob(jobId: string): VideoExportJob | null {
    return this.jobs.get(jobId)?.job ?? null;
  }

  cancelJob(jobId: string): boolean {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.job.status !== 'running') return false;
    entry.job.status = 'cancelled';
    entry.job.finishedAt = new Date().toISOString();
    try { entry.child?.kill('SIGTERM'); } catch {}
    this.emit({ type: 'export', projectId: entry.job.projectId, job: { ...entry.job } });
    return true;
  }

  startExport(projectId: string, options: VideoExportOptions = {}): VideoExportJob {
    const project = this.getProject(projectId);
    if (!project) throw new Error('Video Studio project not found.');
    const ffmpeg = this.ffmpegBin();
    if (!ffmpeg) throw new Error('ffmpeg is required to export video.');
    const totalDur = projectDuration(project);
    if (totalDur <= 0.05) throw new Error('Add at least one clip to the timeline before exporting.');

    const preset: ExportPreset = options.preset && options.preset in EXPORT_PRESETS ? options.preset : 'mp4';
    const meta = EXPORT_PRESETS[preset];
    const safeName = (options.name?.trim() || project.name).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60) || 'export';
    const filename = `${safeName}-${Date.now().toString(36)}.${meta.extension}`;
    const jobId = uid('exp');

    const job: VideoExportJob = {
      id: jobId,
      projectId,
      filename,
      preset,
      status: 'running',
      progress: 0,
      startedAt: new Date().toISOString(),
    };
    const entry = { job, child: null as ChildProcess | null };
    this.jobs.set(jobId, entry);
    this.emit({ type: 'export', projectId, job: { ...job } });

    void this._runExport(structuredClone(project), options, preset, entry).catch((err) => {
      if (entry.job.status === 'cancelled') return;
      entry.job.status = 'failed';
      entry.job.error = err instanceof Error ? err.message : String(err);
      entry.job.finishedAt = new Date().toISOString();
      this.emit({ type: 'export', projectId, job: { ...entry.job } });
    });

    return { ...job };
  }

  private async _runExport(
    project: VideoProject,
    options: VideoExportOptions,
    preset: ExportPreset,
    entry: { job: VideoExportJob; child: ChildProcess | null },
  ) {
    const ffmpeg = this.ffmpegBin();
    const { width, height } = exportDimensions(project.settings, options);
    const fps = Number(options.fps || project.settings.fps || 60);
    const totalDur = Math.max(0.2, projectDuration(project));
    const rangeStart = Math.max(0, options.startTime ?? project.inPoint ?? 0);
    const rangeEnd = Math.min(totalDur, options.endTime ?? project.outPoint ?? totalDur);
    const outDur = Math.max(0.1, rangeEnd - rangeStart);
    const outDir = path.join(this.ensureDirs(project.id), 'exports');
    const outPath = path.join(outDir, entry.job.filename);
    const tmpPath = path.join(outDir, `.tmp-${entry.job.filename}`);

    // Track ordering: bottom-to-top compositing (last video track on bottom, title tracks on top)
    const soloTracks = project.tracks.filter((t) => t.solo);
    const isTrackAudible = (trackId: string) => {
      const t = project.tracks.find((x) => x.id === trackId);
      if (!t || t.muted) return false;
      return soloTracks.length ? Boolean(t.solo) : true;
    };
    const isTrackVisible = (trackId: string) => {
      const t = project.tracks.find((x) => x.id === trackId);
      return Boolean(t && !t.muted);
    };

    const inputs: string[] = [];
    const filterParts: string[] = [];
    const audioLabels: string[] = [];

    // Base black canvas
    let curVideo = 'base';
    if (preset !== 'wav') {
      filterParts.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${totalDur.toFixed(3)}[base]`);
    }

    // Order clips bottom-to-top by reverse track index, then start time
    const trackOrder = new Map(project.tracks.map((t, i) => [t.id, project.tracks.length - i]));
    const sortedClips = [...project.clips].sort(
      (a, b) => (trackOrder.get(a.trackId) ?? 0) - (trackOrder.get(b.trackId) ?? 0) || a.start - b.start,
    );

    let inputIdx = 0;
    let layerIdx = 0;

    for (const clip of sortedClips) {
      if (clip.start + clip.duration <= rangeStart || clip.start >= rangeEnd) continue;

      // Title / Text clip
      if (clip.kind === 'text' && preset !== 'wav') {
        if (!isTrackVisible(clip.trackId) || !clip.text.trim()) continue;
        const nextLabel = `v${++layerIdx}`;
        const fsPx = Math.max(12, Math.round((clip.fontSize || 64) * (height / 1080)));
        const col = (clip.color || '#ffffff').replace('#', '0x');
        const xExpr = `(w-tw)*${(clip.x / 100).toFixed(3)}`;
        const yExpr = `(h-th)*${(clip.y / 100).toFixed(3)}`;
        const enable = `between(t,${clip.start.toFixed(3)},${(clip.start + clip.duration).toFixed(3)})`;
        const parts = [
          `text='${escapeDrawtext(clip.text)}'`,
          `fontsize=${fsPx}`,
          `fontcolor=${col}`,
          `x=${xExpr}`,
          `y=${yExpr}`,
          `enable='${enable}'`,
          'shadowcolor=0x000000@0.65:shadowx=2:shadowy=2',
        ];
        if (clip.textStyle?.background) {
          parts.push(`box=1:boxcolor=${clip.textStyle.background.replace('#', '0x')}@0.75:boxborderw=10`);
        }
        filterParts.push(`[${curVideo}]drawtext=${parts.join(':')}[${nextLabel}]`);
        curVideo = nextLabel;
        continue;
      }

      const media = clip.mediaId ? project.media.find((m) => m.id === clip.mediaId) : null;
      if (!media) continue;
      const file = this.mediaFilePath(project.id, media.file);
      if (!file) continue;

      const idx = inputIdx++;
      if (clip.kind === 'image') {
        inputs.push('-loop', '1', '-t', clip.duration.toFixed(3), '-i', file);
      } else {
        inputs.push('-i', file);
      }

      // Visual layer
      if ((clip.kind === 'video' || clip.kind === 'image') && preset !== 'wav' && isTrackVisible(clip.trackId)) {
        const vLabel = `cv${++layerIdx}`;
        const vChain: string[] = [];
        if (clip.kind === 'video') {
          if (clip.freezeFrame) {
            vChain.push(`trim=start=${clip.in.toFixed(3)}:duration=0.05`, 'setpts=PTS-STARTPTS', `tpad=stop_mode=clone:stop_duration=${clip.duration.toFixed(3)}`);
          } else {
            vChain.push(
              `trim=start=${clip.in.toFixed(3)}:end=${(clip.in + clip.duration * clip.speed).toFixed(3)}`,
              `setpts=(PTS-STARTPTS)/${clip.speed.toFixed(4)}`,
            );
            if (clip.reversed) vChain.push('reverse');
          }
        }
        const cw = Math.max(10, 100 - clip.cropLeft - clip.cropRight) / 100;
        const ch = Math.max(10, 100 - clip.cropTop - clip.cropBottom) / 100;
        if (cw < 0.999 || ch < 0.999) {
          vChain.push(`crop=iw*${cw.toFixed(4)}:ih*${ch.toFixed(4)}:iw*${(clip.cropLeft / 100).toFixed(4)}:ih*${(clip.cropTop / 100).toFixed(4)}`);
        }
        const targetW = Math.max(2, Math.round((width * (clip.scale / 100)) / 2) * 2);
        const targetH = Math.max(2, Math.round((height * (clip.scale / 100)) / 2) * 2);
        vChain.push(`scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`);
        if (Math.abs(clip.brightness) > 0.01 || Math.abs(clip.contrast - 1) > 0.01 || Math.abs(clip.saturation - 1) > 0.01) {
          vChain.push(`eq=brightness=${clip.brightness.toFixed(3)}:contrast=${clip.contrast.toFixed(3)}:saturation=${clip.saturation.toFixed(3)}`);
        }
        if (clip.blur > 0.1) vChain.push(`gblur=sigma=${clip.blur.toFixed(2)}`);
        if (clip.chromaKey?.enabled) {
          vChain.push(`colorkey=${clip.chromaKey.color.replace('#', '0x')}:${clip.chromaKey.similarity.toFixed(2)}:${clip.chromaKey.blend.toFixed(2)}`);
        }
        vChain.push('format=rgba');
        if (clip.opacity < 0.99) vChain.push(`colorchannelmixer=aa=${clip.opacity.toFixed(3)}`);
        if (clip.transition === 'fade' || clip.transition === 'dissolve') {
          const td = Math.min(clip.transitionDuration || 0.5, clip.duration / 2);
          if (td > 0.03) vChain.push(`fade=t=in:st=0:d=${td.toFixed(3)}:alpha=1`);
        }
        if (clip.transitionOut === 'fade') {
          const td = Math.min(clip.transitionOutDuration || 0.5, clip.duration / 2);
          if (td > 0.03) vChain.push(`fade=t=out:st=${Math.max(0, clip.duration - td).toFixed(3)}:d=${td.toFixed(3)}:alpha=1`);
        }
        if (Math.abs(clip.rotation) > 0.1) {
          const rad = (clip.rotation * Math.PI) / 180;
          vChain.push(`rotate=${rad.toFixed(5)}:ow=rotw(${rad.toFixed(5)}):oh=roth(${rad.toFixed(5)}):c=none`);
        }
        vChain.push(`setpts=PTS+${clip.start.toFixed(3)}/TB`);
        filterParts.push(`[${idx}:v]${vChain.join(',')}[${vLabel}]`);

        const nextOut = `v${++layerIdx}`;
        const ox = `(W-w)*${(clip.x / 100).toFixed(3)}`;
        const oy = `(H-h)*${(clip.y / 100).toFixed(3)}`;
        const enable = `between(t,${clip.start.toFixed(3)},${(clip.start + clip.duration).toFixed(3)})`;
        filterParts.push(`[${curVideo}][${vLabel}]overlay=x=${ox}:y=${oy}:eof_action=pass:enable='${enable}'[${nextOut}]`);
        curVideo = nextOut;
      }

      // Audio layer
      if ((clip.kind === 'audio' || clip.kind === 'video') && media.hasAudio && !clip.muted && !clip.freezeFrame && isTrackAudible(clip.trackId)) {
        const aLabel = `ca${++layerIdx}`;
        const aChain: string[] = [
          `atrim=start=${clip.in.toFixed(3)}:end=${(clip.in + clip.duration * clip.speed).toFixed(3)}`,
          'asetpts=PTS-STARTPTS',
          ...atempoFilters(clip.speed),
        ];
        if (clip.noiseReduction) aChain.push('afftdn=nf=-25');
        if (Math.abs(clip.volume - 1) > 0.01) aChain.push(`volume=${clip.volume.toFixed(3)}`);
        if (clip.fadeIn > 0.02) aChain.push(`afade=t=in:st=0:d=${clip.fadeIn.toFixed(3)}`);
        if (clip.fadeOut > 0.02) aChain.push(`afade=t=out:st=${Math.max(0, clip.duration - clip.fadeOut).toFixed(3)}:d=${clip.fadeOut.toFixed(3)}`);
        const delayMs = Math.round(clip.start * 1000);
        if (delayMs > 0) aChain.push(`adelay=${delayMs}|${delayMs}`);
        filterParts.push(`[${idx}:a]${aChain.join(',')}[${aLabel}]`);
        audioLabels.push(`[${aLabel}]`);
      }
    }

    // Final trim to In/Out range
    let finalVideo = curVideo;
    if (preset !== 'wav') {
      filterParts.push(`[${curVideo}]trim=start=${rangeStart.toFixed(3)}:end=${rangeEnd.toFixed(3)},setpts=PTS-STARTPTS[vout]`);
      finalVideo = 'vout';
    }

    let finalAudio: string | null = null;
    if (audioLabels.length) {
      const mixIn = audioLabels.length > 1
        ? `${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0,alimiter=limit=0.95`
        : `${audioLabels[0]}anull`;
      filterParts.push(`${mixIn},atrim=start=${rangeStart.toFixed(3)}:end=${rangeEnd.toFixed(3)},asetpts=PTS-STARTPTS[aout]`);
      finalAudio = 'aout';
    } else if (preset === 'wav') {
      filterParts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${outDur.toFixed(3)}[aout]`);
      finalAudio = 'aout';
    }

    const q = options.quality ?? 'high';
    const meta = EXPORT_PRESETS[preset];
    const buildEncodeArgs = (useGpu: boolean): string[] => {
      if (preset === 'wav') return ['-map', `[${finalAudio}]`, '-vn', '-c:a', 'pcm_s16le', '-ar', '48000'];
      const crf = { high: '18', balanced: '23', small: '28' }[q];
      const vArgs = useGpu && meta.gpu
        ? ['-c:v', meta.gpu, '-preset', { high: 'p6', balanced: 'p5', small: 'p4' }[q], '-rc', 'vbr', '-cq', crf, '-b:v', '0']
        : preset === 'mov'
          ? ['-c:v', 'prores_ks', '-profile:v', '2']
          : preset === 'webm'
            ? ['-c:v', 'libvpx-vp9', '-crf', { high: '24', balanced: '32', small: '40' }[q], '-b:v', '0', '-row-mt', '1']
            : ['-c:v', meta.video, '-preset', 'veryfast', '-crf', crf];
      const maps = ['-map', `[${finalVideo}]`, ...(finalAudio ? ['-map', `[${finalAudio}]`] : [])];
      const aArgs = finalAudio
        ? ['-c:a', meta.audio, ...(meta.audio === 'aac' || meta.audio === 'libopus' ? ['-b:a', '192k'] : [])]
        : ['-an'];
      return [
        ...maps,
        ...vArgs,
        '-r', String(fps),
        '-pix_fmt', meta.pixelFormat,
        ...aArgs,
        ...(meta.extension === 'mp4' || meta.extension === 'mov' ? ['-movflags', '+faststart'] : []),
      ];
    };

    const runPass = (useGpu: boolean) => {
      const args = [
        '-hide_banner', '-loglevel', 'info', '-y',
        ...inputs,
        '-filter_complex', filterParts.join(';'),
        ...buildEncodeArgs(useGpu),
        tmpPath,
      ];
      return spawnBin(ffmpeg, args, {
        timeoutMs: 30 * 60_000,
        onChild: (c) => { entry.child = c; },
        onStderr: (line) => {
          const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
          if (m) {
            const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
            const pct = Math.min(99, Math.max(0, Math.round((sec / outDur) * 100)));
            if (pct !== entry.job.progress) {
              entry.job.progress = pct;
              this.emit({ type: 'export', projectId: project.id, job: { ...entry.job } });
            }
          }
        },
      });
    };

    const tryGpu = Boolean(options.useGpu && meta.gpu);
    let res = await runPass(tryGpu);
    if (res.code !== 0 && tryGpu && entry.job.status !== 'cancelled') {
      fs.rmSync(tmpPath, { force: true });
      res = await runPass(false);
    }

    entry.child = null;
    if (entry.job.status === 'cancelled') {
      fs.rmSync(tmpPath, { force: true });
      return;
    }
    if (res.code !== 0 || !fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
      throw new Error(res.stderr.trim().slice(-600) || `FFmpeg exited with code ${res.code}`);
    }
    fs.renameSync(tmpPath, outPath);
    const stat = fs.statSync(outPath);
    entry.job.status = 'done';
    entry.job.progress = 100;
    entry.job.bytes = stat.size;
    entry.job.url = `/api/studio/video/projects/${encodeURIComponent(project.id)}/exports/${encodeURIComponent(entry.job.filename)}`;
    entry.job.downloadUrl = `${entry.job.url}?download=1`;
    entry.job.finishedAt = new Date().toISOString();
    this.emit({ type: 'export', projectId: project.id, job: { ...entry.job } });
  }
}
