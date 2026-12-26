import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { Auth } from '../auth.ts';
import type { Config, ConfigStore, HwAccel } from '../config.ts';
import type { PlayStatus } from '../contracts/index.ts';
import type { ItemRow } from '../db.ts';
import { buildTranscodeArgs, extractInitCodecs, type FFmpeg, type TranscodeRequest } from '../ffmpeg.ts';
import { HttpError, sendFile } from '../http.ts';
import { isAgentRequest, type Locks } from '../lock.ts';
import { DIRECT_TYPES, outputSize, type Decision, type PlayTransport } from './decision.ts';
import { formatHlsPlaylist } from './playlist.ts';
import type { Transcoder } from './transcoder.ts';

export interface SessionLockContext {
  lockOwner?: string;
  unlockToken?: string;
}

export interface PlaySession {
  id: string;
  itemId: number;
  libraryId: number;
  itemPath: string;
  itemContainer: string | null;
  /** The paired device that created this session (its key in src/auth.ts), or null for local sessions. */
  ownerToken: string | null;
  /** Lock owner & unlock token active when the session was created. */
  lockOwner?: string;
  unlockToken?: string;
  mode: 'direct' | 'transcode';
  transport: PlayTransport;
  width: number | null;
  height: number | null;
  duration: number | null;
  videoKbps: number;
  request: TranscodeRequest | null;
  dir: string | null;
  child: ChildProcess | null;
  starting: Promise<void> | null;
  hwAccelUsed: HwAccel;
  hwFallback: boolean;
  upscaleFallback: boolean;
  done: boolean;
  error: string | null;
  errorStatus: number | null;
  lastUsed: number;
  lastRequestedSegment: number;
  prunedThrough: number;
  segmentsReady: number;
  highestSegment: number;
  pausedByThrottle: boolean;
  /** Cached byte sizes of immutable finished fMP4 segments so budget/throttle checks avoid re-statting every file. */
  segmentSizes: Map<string, number>;
  initCodecs?: string[];
  disposal?: Promise<void>;
  cacheFull?: boolean;
}

/** An HLS conversion nobody has asked for anything from in this long is stopped and its files deleted. */
const HLS_IDLE_MS = 45 * 60_000;
/** Unstarted sessions (planned but never fetched) are reclaimed much sooner. */
const HLS_UNSTARTED_IDLE_MS = 3 * 60_000;
/** Direct-play tokens use no disk or CPU, so keep them alive for a long pause. */
const DIRECT_IDLE_MS = 4 * 60 * 60_000;
const HLS_FIRST_SEGMENT_MS = 25_000;
const HLS_CACHE_FULL = 'The temporary HLS cache is full. Try a lower quality or stop another stream.';
/** Keep ffmpeg paced ahead of playback so 3+ hour videos never thrash I/O or fill the temporary cache. */
const HLS_THROTTLE_HIGH_SEGMENTS = 20;
const HLS_THROTTLE_LOW_SEGMENTS = 12;
/**
 * Segments listed past the furthest one the player has asked for. ffmpeg's lead beyond this stays unlisted,
 * so the playlist grows by one segment each time the player takes one, even while ffmpeg is paused. A live
 * playlist that stops growing for 1.5 target durations breaks RFC 8216 section 6.2.1, and Apple's player
 * freezes on it. Must stay below HLS_THROTTLE_LOW_SEGMENTS so a paused ffmpeg always has unlisted segments left.
 */
const HLS_LIST_AHEAD_SEGMENTS = 8;
/** Segments kept behind the current playhead before rolling eviction trims watched segments. */
const HLS_KEEP_BEHIND_SEGMENTS = 8;
/** Soft per-session cache cap before rolling eviction trims watched segments on long videos. */
const HLS_SESSION_SOFT_CAP_BYTES = 192 * 1024 ** 2;
/** Interval between asynchronous HLS cache budget & throttle sweeps. */
const HLS_BUDGET_INTERVAL_MS = 1000;

const PLAY_MEDIA_FILE = /^(direct|master\.m3u8|index\.m3u8|init\.mp4|seg\d{5}\.m4s|stream)$/;
const HLS_MEDIA_FILE = /^(master\.m3u8|index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/;

export function isPlayMediaFile(file: string): boolean {
  return PLAY_MEDIA_FILE.test(file);
}

export function isHlsMediaFile(file: string): boolean {
  return HLS_MEDIA_FILE.test(file);
}

/** Streams a file as it is. */
export function sendDirectFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  container: string | null,
  cache = 'private, max-age=3600',
) {
  const type = DIRECT_TYPES[container ?? ''] ?? 'application/octet-stream';
  return sendFile(req, res, filePath, { type, cache });
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Every playback in progress, and the HLS conversions behind them: starting, pacing, trimming and serving. */
export class PlaySessions {
  private ff: FFmpeg;
  private store: ConfigStore;
  private transcoder: Transcoder;
  private locks?: Locks;
  private sessions = new Map<string, PlaySession>();
  private hlsReaper: NodeJS.Timeout;
  private hlsBudgetCheck?: NodeJS.Timeout;
  private hlsBudgetRunning = false;

  constructor(ff: FFmpeg, store: ConfigStore, transcoder: Transcoder, locks?: Locks) {
    this.ff = ff;
    this.store = store;
    this.transcoder = transcoder;
    this.locks = locks;
    // Conversions left behind when the server last stopped.
    fs.rmSync(store.path('cache', 'hls'), { recursive: true, force: true });
    this.hlsReaper = setInterval(() => {
      const now = Date.now();
      for (const [id, sess] of this.sessions) {
        const ttl = sess.mode === 'direct'
          ? DIRECT_IDLE_MS
          : sess.lastRequestedSegment < 0 && !sess.child && !sess.starting
            ? HLS_UNSTARTED_IDLE_MS
            : HLS_IDLE_MS;
        if (now - sess.lastUsed > ttl) void this.stopSession(id);
      }
    }, 60_000);
    this.hlsReaper.unref();
  }

  activity(auth: Auth) {
    return [...this.sessions.values()]
      .filter((s) => !(this.locks?.hidden(s.itemPath) || this.locks?.hiddenLibrary(s.libraryId)))
      .map(({ mode, transport, height, ownerToken }) => ({
        mode, transport, height, device: ownerToken ? auth.deviceName(ownerToken) : 'Server computer',
      }));
  }

  get busy() {
    const now = Date.now();
    // HLS/transcode sessions always count. Direct-play uses no ffmpeg, but a recently used token means a
    // tab is still watching — only long-abandoned direct sessions (no requests for HLS_IDLE_MS) stop
    // blocking idle restarts, instead of waiting out the multi-hour direct reaper.
    return [...this.sessions.values()].some(
      (s) => s.mode !== 'direct' || now - s.lastUsed < HLS_IDLE_MS,
    );
  }

  /** A new session ID, hard enough to guess that knowing it is permission to play. */
  newId() {
    return randomBytes(24).toString('base64url');
  }

  /** Where an HLS session keeps its files. */
  hlsDir(id: string) {
    return this.store.path('cache', 'hls', id);
  }

  /** Remembers a playback. Without a `request` the file plays as it is. ffmpeg starts when the player first asks. */
  add(
    id: string,
    item: ItemRow,
    d: Decision,
    ownerToken: string | null,
    transport: PlayTransport,
    request: TranscodeRequest | null,
    lockCtx?: SessionLockContext,
  ) {
    this.sessions.set(id, {
      id,
      itemId: item.id,
      libraryId: item.library_id,
      itemPath: item.path,
      itemContainer: item.container,
      ownerToken,
      lockOwner: lockCtx?.lockOwner,
      unlockToken: lockCtx?.unlockToken,
      mode: request ? 'transcode' : 'direct',
      transport,
      width: d.width,
      height: d.height,
      duration: item.duration,
      videoKbps: d.videoKbps,
      request,
      dir: request?.hlsDir ?? null,
      child: null,
      starting: null,
      hwAccelUsed: 'none',
      hwFallback: false,
      upscaleFallback: false,
      done: !request,
      error: null,
      errorStatus: null,
      lastUsed: Date.now(),
      lastRequestedSegment: -1,
      prunedThrough: -1,
      segmentsReady: 0,
      highestSegment: -1,
      pausedByThrottle: false,
      segmentSizes: new Map(),
    });
  }

  private assertVisible(sess: PlaySession, req?: IncomingMessage) {
    if (!this.locks) return;
    if (req && isAgentRequest(req) && this.locks.isLocked(sess.itemPath, sess.libraryId)) {
      throw new HttpError(404, 'Session not found.');
    }
    if (!this.locks.visibleTo(sess.unlockToken, sess.lockOwner ?? '', sess.itemPath, sess.libraryId)) {
      throw new HttpError(404, 'Session not found.');
    }
  }

  /**
   * Verify a playback session token for cookie-free media requests (iOS AVPlayer, WKWebView, Android WebView).
   * Returns 'ok' when the session exists and its owning device (if paired) is still paired.
   */
  authorize(sid: string, auth: Auth): 'ok' | 'missing' | 'revoked' {
    const sess = this.sessions.get(sid);
    if (!sess) return 'missing';
    // A headless server that is updating may run this file with the auth.ts it started with, which has no keys.
    const owner = (key: string) => (typeof auth.deviceForKey === 'function' ? auth.deviceForKey(key) : auth.deviceForToken(key));
    if (sess.ownerToken && !owner(sess.ownerToken)) {
      void this.stopSession(sid);
      return 'revoked';
    }
    return 'ok';
  }

  /** Immediately revoke and stop all playback sessions created by an unpaired device. */
  async revokeOwner(ownerToken: string) {
    const ids: string[] = [];
    for (const [id, sess] of this.sessions) {
      if (sess.ownerToken === ownerToken) ids.push(id);
    }
    await Promise.all(ids.map((id) => this.stopSession(id)));
  }

  /** Immediately stop all active playback sessions for `owner` whose items are no longer visible under locks. */
  async stopHiddenSessions(owner: string, token?: string) {
    if (!this.locks) return;
    const ids: string[] = [];
    for (const [id, sess] of this.sessions) {
      if (sess.lockOwner !== owner) continue;
      if (!this.locks.visibleTo(token ?? sess.unlockToken, owner, sess.itemPath, sess.libraryId)) {
        ids.push(id);
      }
    }
    await Promise.all(ids.map((id) => this.stopSession(id)));
  }

  private async startHlsProcess(sess: PlaySession, cfg: Config) {
    // ensureHlsReady holds a pending slot across encodeConfig(); retries take a fresh one here.
    if (!this.transcoder.ensureTranscodeSlot()) this.transcoder.rejectTranscodeBusy(sess);
    const dir = sess.dir!;
    const req = sess.request!;
    await fs.promises.mkdir(dir, { recursive: true });
    sess.hwAccelUsed = cfg.hwAccel;
    sess.done = false;
    sess.error = null;
    sess.errorStatus = null;
    sess.prunedThrough = -1;
    sess.segmentsReady = 0;
    sess.highestSegment = -1;
    sess.pausedByThrottle = false;
    sess.segmentSizes.clear();
    sess.initCodecs = undefined;
    let child: ChildProcess;
    try {
      child = this.ff.spawnStream(buildTranscodeArgs(req, cfg));
    } catch (err) {
      this.transcoder.releaseTranscodeSlot();
      throw err;
    }
    sess.child = child;
    this.transcoder.beginTranscode(child);
    this.hlsBudgetCheck ??= setInterval(() => {
      void this.enforceHlsBudget();
    }, HLS_BUDGET_INTERVAL_MS).unref();
    let stderr = '';
    child.stderr!.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString()).slice(-4000);
    });
    const finish = (error: string | null) => {
      this.transcoder.transcodes.delete(child);
      if (sess.child !== child) return;
      sess.done = true;
      sess.error = error;
      if (error) {
        sess.errorStatus = 500;
        console.error(`[transcode] HLS conversion of item ${sess.itemId} failed: ${error}`);
      }
    };
    child.on('error', (err) => finish(`could not start ffmpeg: ${err.message}`));
    child.on('close', (code, signal) => {
      if (sess.done || sess.child !== child) return;
      finish(code && !signal ? `ffmpeg exited with ${code}: ${stderr.replaceAll(req.input, '<file>').trim()}` : null);
    });
  }

  private async waitForFirstHlsSegment(sess: PlaySession, deadline: number): Promise<string> {
    const playlistPath = path.join(sess.dir!, 'index.m3u8');
    const initPath = path.join(sess.dir!, 'init.mp4');
    let text = '';
    for (;;) {
      try {
        text = await fs.promises.readFile(playlistPath, 'utf8');
      } catch {
        text = '';
      }
      if (
        (text.includes('#EXTINF') && await fileExists(initPath)) ||
        !this.sessions.has(sess.id) ||
        sess.cacheFull ||
        sess.done ||
        Date.now() > deadline
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return text;
  }

  /**
   * Ensure an HLS session has started ffmpeg and produced init.mp4 + its first segment.
   * Coalesces concurrent playlist requests and automatically retries with CPU if a hardware
   * encoder fails before producing playable output.
   */
  private async ensureHlsReady(sess: PlaySession): Promise<string> {
    const playlistPath = path.join(sess.dir!, 'index.m3u8');
    if (sess.starting) {
      await sess.starting;
    } else if (!sess.child) {
      const startPromise = (async () => {
        // Reserve the slot before probing hardware so concurrent HLS starts cannot overrun maxTranscodes.
        if (!this.transcoder.takeTranscodeSlot()) this.transcoder.rejectTranscodeBusy(sess);
        let cfg: Config;
        try {
          if (sess.request!.upscaleTo) {
            const shadersAvailable = sess.request!.shadersAvailable ?? (await this.ff.upscaleWorks()).shaders;
            sess.request = {
              ...sess.request!,
              upscalePreset: sess.request!.upscalePreset ?? this.store.config.upscalePreset,
              shaderCacheDir: sess.request!.shaderCacheDir === undefined ? this.store.path('cache', 'placebo') : sess.request!.shaderCacheDir,
              shadersAvailable,
            };
          }
          cfg = await this.transcoder.encodeConfig(sess.request!);
        } catch (err) {
          this.transcoder.releaseTranscodeSlot();
          throw err;
        }
        if (!this.sessions.has(sess.id) || sess.disposal) {
          this.transcoder.releaseTranscodeSlot();
          return;
        }
        await this.startHlsProcess(sess, cfg);
        const deadline = Date.now() + HLS_FIRST_SEGMENT_MS;
        let text = await this.waitForFirstHlsSegment(sess, deadline);
        // If GPU upscaling failed before producing the first segment, retry once without upscaling.
        if (
          !text.includes('#EXTINF') &&
          sess.done &&
          sess.error &&
          sess.request!.upscaleTo &&
          this.sessions.has(sess.id) &&
          !sess.disposal &&
          !sess.cacheFull &&
          await fileExists(sess.request!.input)
        ) {
          console.error(`[transcode] upscaling failed for item ${sess.itemId}; retrying without it.`);
          sess.upscaleFallback = true;
          const activeReq = sess.request!;
          const restoredKbps = activeReq.baseVideoKbps ?? activeReq.videoKbps;
          sess.request = {
            ...activeReq,
            upscaleTo: null,
            videoKbps: restoredKbps,
            needs: activeReq.needs ? { ...activeReq.needs, upscale: false } : undefined,
          };
          sess.videoKbps = restoredKbps;
          sess.child = null;
          await fs.promises.rm(sess.dir!, { recursive: true, force: true }).catch(() => {});
          await this.startHlsProcess(sess, cfg);
          text = await this.waitForFirstHlsSegment(sess, Date.now() + HLS_FIRST_SEGMENT_MS);
        }
        // Automatic runtime fallback: if a hardware encoder failed before producing the first segment,
        // retry seamlessly on CPU so the viewer never has to touch server conversion settings.
        if (
          !text.includes('#EXTINF') &&
          sess.done &&
          sess.error &&
          cfg.hwAccel !== 'none' &&
          this.sessions.has(sess.id) &&
          !sess.disposal &&
          !sess.cacheFull &&
          await fileExists(sess.request!.input)
        ) {
          console.error(`[transcode] ${cfg.hwAccel} failed for item ${sess.itemId}; retrying with processor.`);
          sess.hwFallback = true;
          sess.child = null;
          await fs.promises.rm(sess.dir!, { recursive: true, force: true }).catch(() => {});
          await this.startHlsProcess(sess, { ...cfg, hwAccel: 'none' });
          await this.waitForFirstHlsSegment(sess, Date.now() + HLS_FIRST_SEGMENT_MS);
        }
        await this.enforceHlsBudget();
      })().finally(() => {
        sess.starting = null;
      });
      sess.starting = startPromise;
      await startPromise;
    }

    if (!this.sessions.has(sess.id)) throw new HttpError(404, 'That stream has ended.');
    if (sess.cacheFull) throw new HttpError(507, HLS_CACHE_FULL);

    let text = '';
    try {
      text = await fs.promises.readFile(playlistPath, 'utf8');
    } catch {}
    if (!text.includes('#EXTINF')) {
      const msg = sess.error
        ? 'The server could not convert this video. Check the server log for ffmpeg errors.'
        : 'The conversion is taking too long to start.';
      sess.errorStatus = sess.errorStatus ?? 500;
      throw new HttpError(sess.errorStatus, msg);
    }
    return text;
  }

  private formatEventPlaylist(sess: PlaySession, raw: string): string {
    return formatHlsPlaylist(raw, {
      copyVideo: !!sess.request?.copyVideo,
      prunedThrough: sess.prunedThrough,
      // Rubicon's own MSE player copes with a playlist that pauses, and seeks into every converted segment it lists.
      listThrough: sess.transport === 'hls-mse' ? undefined : Math.max(-1, sess.lastRequestedSegment) + HLS_LIST_AHEAD_SEGMENTS,
    });
  }

  private async buildMasterPlaylist(sess: PlaySession): Promise<string> {
    let codecs = sess.initCodecs;
    if (!codecs) {
      const initPath = path.join(sess.dir!, 'init.mp4');
      try {
        const parsed = extractInitCodecs(await fs.promises.readFile(initPath)).codecs;
        codecs = parsed;
        if (parsed.length) sess.initCodecs = parsed;
      } catch {
        codecs = [];
      }
    }
    const bandwidth = (sess.videoKbps + 192) * 1000;
    const attrs = [`BANDWIDTH=${bandwidth}`];
    if (sess.width && sess.height && sess.request) {
      const { width, height } = outputSize(sess, sess.request);
      attrs.push(`RESOLUTION=${width}x${height}`);
    }
    if (codecs.length) attrs.push(`CODECS="${codecs.join(',')}"`);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
    if (sess.request && !sess.request.copyVideo) lines.push('#EXT-X-INDEPENDENT-SEGMENTS');
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`, 'index.m3u8', '');
    return lines.join('\n');
  }

  private async scanSessionDir(
    dir: string,
    cache?: Map<string, number>,
  ): Promise<{ bytes: number; maxSegment: number; segments: { idx: number; name: string; size: number }[] } | null> {
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return null;
    }
    let bytes = 0;
    let maxSegment = -1;
    const segments: { idx: number; name: string; size: number }[] = [];
    const toStat: { name: string; idx: number }[] = [];
    const present = cache ? new Set<string>(names) : null;
    if (cache && present) {
      for (const name of cache.keys()) if (!present.has(name)) cache.delete(name);
    }
    for (const name of names) {
      const m = /^seg(\d{5})\.m4s$/.exec(name);
      const idx = m ? Number(m[1]) : -1;
      if (idx >= 0 && cache) {
        const cachedSize = cache.get(name);
        if (cachedSize !== undefined) {
          bytes += cachedSize;
          if (idx > maxSegment) maxSegment = idx;
          segments.push({ idx, name, size: cachedSize });
          continue;
        }
      }
      toStat.push({ name, idx });
    }
    if (toStat.length) {
      const stats = await Promise.all(toStat.map(({ name }) => fs.promises.stat(path.join(dir, name)).catch(() => null)));
      for (let i = 0; i < toStat.length; i++) {
        const { name, idx } = toStat[i];
        const size = stats[i]?.size ?? 0;
        bytes += size;
        if (idx >= 0) {
          // Segments are atomically renamed into place via ffmpeg's temp_file flag, so their sizes are immutable.
          if (cache && size > 0) cache.set(name, size);
          if (idx > maxSegment) maxSegment = idx;
          segments.push({ idx, name, size });
        }
      }
    }
    return { bytes, maxSegment, segments };
  }

  /**
   * Pace ffmpeg ahead of playback on POSIX so multi-hour conversions never flood the disk or starve
   * the player for I/O. Resumes immediately whenever the viewer catches up to the low-water mark.
   */
  private applyThrottle(sess: PlaySession, highest: number) {
    if (process.platform === 'win32') return;
    if (!sess.dir || !sess.child || sess.done || sess.disposal || sess.child.exitCode !== null) return;
    if (highest < 0) return;
    sess.highestSegment = Math.max(sess.highestSegment, highest);
    const anchor = Math.max(0, sess.lastRequestedSegment);
    const ahead = highest - anchor;
    if (!sess.pausedByThrottle && ahead >= HLS_THROTTLE_HIGH_SEGMENTS) {
      try {
        sess.child.kill('SIGSTOP');
        sess.pausedByThrottle = true;
      } catch {}
    } else if (sess.pausedByThrottle && ahead <= HLS_THROTTLE_LOW_SEGMENTS) {
      try {
        sess.child.kill('SIGCONT');
        sess.pausedByThrottle = false;
      } catch {}
    }
  }

  private async updateThrottle(sess: PlaySession, maxProduced?: number) {
    if (process.platform === 'win32') return;
    if (!sess.dir || !sess.child || sess.done || sess.disposal || sess.child.exitCode !== null) return;
    // Fast path: when ffmpeg is paused, highestSegment cannot increase until we resume it, so skip readdir/stat.
    if (sess.pausedByThrottle && sess.highestSegment >= 0) {
      this.applyThrottle(sess, sess.highestSegment);
      return;
    }
    if (maxProduced !== undefined) {
      this.applyThrottle(sess, maxProduced);
      return;
    }
    const scan = await this.scanSessionDir(sess.dir, sess.segmentSizes);
    if (scan) sess.segmentsReady = scan.segments.length;
    this.applyThrottle(sess, scan?.maxSegment ?? -1);
  }

  /** Delete already-watched HLS segments behind the playhead so 3+ hour streams run in bounded disk space. */
  private async pruneWatchedSegments(
    sess: PlaySession,
    keepBehind: number,
    segments?: { idx: number; name: string; size: number }[],
  ): Promise<number> {
    if (!sess.dir || sess.lastRequestedSegment < keepBehind) return 0;
    const cutoff = sess.lastRequestedSegment - keepBehind;
    if (cutoff <= sess.prunedThrough) return 0;
    const list = segments ?? (await this.scanSessionDir(sess.dir, sess.segmentSizes))?.segments ?? [];
    let freed = 0;
    let maxPruned = sess.prunedThrough;
    for (const seg of list) {
      if (seg.idx > cutoff) continue;
      try {
        await fs.promises.rm(path.join(sess.dir, seg.name), { force: true });
        sess.segmentSizes.delete(seg.name);
        freed += seg.size;
        if (seg.idx > maxPruned) maxPruned = seg.idx;
      } catch {}
    }
    sess.prunedThrough = maxPruned;
    return freed;
  }

  private async enforceHlsBudget() {
    if (this.hlsBudgetRunning) return;
    this.hlsBudgetRunning = true;
    try {
      const limit = this.store.config.maxHlsCacheBytes;
      const softCap = Math.min(HLS_SESSION_SOFT_CAP_BYTES, Math.floor(limit * 0.5));
      const active: { sess: PlaySession; bytes: number; segments: { idx: number; name: string; size: number }[] }[] = [];
      let total = 0;
      for (const sess of [...this.sessions.values()]) {
        if (!sess.dir || sess.disposal) continue;
        if (!sess.child && !sess.done) continue;
        const scan = await this.scanSessionDir(sess.dir, sess.segmentSizes);
        if (!scan) continue;
        sess.segmentsReady = scan.segments.length;
        this.applyThrottle(sess, scan.maxSegment);
        let { bytes, segments } = scan;
        if (bytes > softCap && sess.lastRequestedSegment >= HLS_KEEP_BEHIND_SEGMENTS) {
          const freed = await this.pruneWatchedSegments(sess, HLS_KEEP_BEHIND_SEGMENTS, segments);
          if (freed > 0) {
            bytes = Math.max(0, bytes - freed);
            segments = segments.filter((s) => s.idx > sess.prunedThrough);
            sess.segmentsReady = segments.length;
          }
        }
        total += bytes;
        active.push({ sess, bytes, segments });
      }
      if (total <= limit) return;
      // Before aborting any stream, aggressively prune already-watched segments down to 2 behind the playhead.
      for (const entry of active) {
        const freed = await this.pruneWatchedSegments(entry.sess, 2, entry.segments);
        if (freed > 0) {
          entry.bytes = Math.max(0, entry.bytes - freed);
          total = Math.max(0, total - freed);
        }
      }
      if (total <= limit) return;
      active.sort((a, b) => b.bytes - a.bytes);
      for (const { sess, bytes } of active) {
        sess.cacheFull = true;
        sess.errorStatus = 507;
        sess.error = HLS_CACHE_FULL;
        void this.disposeSessionFiles(sess);
        total -= bytes;
        if (total <= limit) break;
      }
    } finally {
      this.hlsBudgetRunning = false;
    }
  }

  private disposeSessionFiles(sess: PlaySession): Promise<void> {
    sess.disposal ??= (async () => {
      const child = sess.child;
      if (child && !sess.done) {
        await new Promise<void>((resolve) => {
          child.once('close', () => resolve());
          if (child.exitCode === null && !child.killed) {
            if (sess.pausedByThrottle && process.platform !== 'win32') {
              try { child.kill('SIGCONT'); } catch {}
              sess.pausedByThrottle = false;
            }
            child.kill('SIGKILL');
          } else {
            resolve();
          }
        });
      }
      if (sess.dir) {
        try {
          await fs.promises.rm(sess.dir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          console.error('[transcode] Could not remove temporary HLS files.');
        }
      }
    })();
    this.stopHlsBudgetIfIdle();
    return sess.disposal;
  }

  /** Stop the periodic HLS cache scanner once no HLS session still has a cache directory. */
  private stopHlsBudgetIfIdle() {
    if (!this.hlsBudgetCheck) return;
    // Keep scanning while any live session owns an HLS dir (including after ffmpeg exits, until dispose).
    const needs = [...this.sessions.values()].some((s) => s.dir && !s.disposal);
    if (needs) return;
    clearInterval(this.hlsBudgetCheck);
    this.hlsBudgetCheck = undefined;
  }

  /** Serve a file belonging to a tokenized playback session: direct, master/event HLS, segments or progressive stream. */
  async playFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    const sess = this.sessions.get(id);
    if (!sess || !isPlayMediaFile(file)) throw new HttpError(404, 'That stream has ended.');
    this.assertVisible(sess, req);
    sess.lastUsed = Date.now();

    if (file === 'direct') {
      if (sess.mode !== 'direct') throw new HttpError(404, 'That stream has ended.');
      const cache = this.locks?.isLocked(sess.itemPath, sess.libraryId) ? 'no-store' : 'private, max-age=3600';
      return sendDirectFile(req, res, sess.itemPath, sess.itemContainer, cache);
    }

    if (file === 'stream') {
      if (sess.transport !== 'progressive' || !sess.request) throw new HttpError(404, 'That stream has ended.');
      return this.transcoder.streamProgressive(req, res, sess.itemId, sess.request, sess);
    }

    return this.serveHlsSessionFile(req, res, sess, file);
  }

  /** Serve a file of a legacy /api/hls/:sid/:file session. */
  async hlsFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    const sess = this.sessions.get(id);
    if (!sess || !isHlsMediaFile(file)) throw new HttpError(404, 'That stream has ended.');
    this.assertVisible(sess, req);
    sess.lastUsed = Date.now();
    return this.serveHlsSessionFile(req, res, sess, file);
  }

  private async serveHlsSessionFile(req: IncomingMessage, res: ServerResponse, sess: PlaySession, file: string) {
    if (!sess.dir || !sess.request) throw new HttpError(404, 'That stream has ended.');
    if (sess.cacheFull) throw new HttpError(507, HLS_CACHE_FULL);

    if (file !== 'index.m3u8' && file !== 'master.m3u8') {
      const segMatch = /^seg(\d{5})\.m4s$/.exec(file);
      if (segMatch) {
        const idx = Number(segMatch[1]);
        if (idx > sess.lastRequestedSegment) {
          sess.lastRequestedSegment = idx;
          void this.updateThrottle(sess);
        }
      }
      const p = path.join(sess.dir, file);
      const cache = this.locks?.isLocked(sess.itemPath, sess.libraryId) ? 'no-store' : 'private, max-age=3600';
      return sendFile(req, res, p, { type: 'video/mp4', cache });
    }

    const headers = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    const raw = await this.ensureHlsReady(sess);
    const body = file === 'master.m3u8' ? await this.buildMasterPlaylist(sess) : this.formatEventPlaylist(sess, raw);
    res.writeHead(200, headers);
    res.end(body);
  }

  /** Diagnostic status for a playback session, so the client can surface real server errors instead of guessing. */
  playStatus(id: string, req?: IncomingMessage): PlayStatus {
    const sess = this.sessions.get(id);
    if (!sess) throw new HttpError(404, 'That stream has ended.');
    this.assertVisible(sess, req);
    sess.lastUsed = Date.now();
    const segmentsReady = sess.segmentsReady;
    const state = sess.cacheFull || sess.error
      ? 'error'
      : sess.mode === 'direct'
        ? 'ready'
        : sess.done
          ? 'done'
          : segmentsReady > 0
            ? 'ready'
            : sess.child || sess.starting
              ? 'starting'
              : 'idle';
    return {
      state,
      mode: sess.mode,
      transport: sess.transport,
      hwAccel: sess.hwAccelUsed,
      hwFallback: sess.hwFallback,
      upscaleFallback: sess.upscaleFallback,
      segmentsReady,
      prunedThrough: sess.prunedThrough,
      throttled: sess.pausedByThrottle,
      done: sess.done,
      error: sess.cacheFull ? HLS_CACHE_FULL : sess.error ? 'The server could not convert this video. Check the server log for ffmpeg errors.' : null,
      errorStatus: sess.errorStatus,
    };
  }

  async stopSession(id: string) {
    const sess = this.sessions.get(id);
    if (!sess) return;
    this.sessions.delete(id);
    await this.disposeSessionFiles(sess);
  }

  async stopAll() {
    clearInterval(this.hlsReaper);
    const sessionChildren = new Set([...this.sessions.values()].map((sess) => sess.child));
    for (const c of this.transcoder.transcodes) if (!sessionChildren.has(c)) c.kill('SIGKILL');
    await Promise.all([...this.sessions.keys()].map((id) => this.stopSession(id)));
  }
}
