import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Auth } from './auth.ts';
import type { Config, ConfigStore, HwAccel } from './config.ts';
import { mediaInfo, parseExternalSubs, type Catalog, type ImageSource } from './catalog.ts';
import type { PlayRequest, PlayStatus } from './contracts/index.ts';
import type { ItemRow } from './db.ts';
import type { EncoderNeeds } from './encoders.ts';
import { buildTranscodeArgs, extractInitCodecs, HLS_SEGMENT_SECONDS, type FFmpeg, type TranscodeRequest } from './ffmpeg.ts';
import { HttpError, sendFile } from './http.ts';

/** Limits concurrent ffmpeg helper jobs (thumbnails, subtitle extraction) and dedupes identical ones. */
class JobPool {
  private active = 0;
  private waiting: (() => void)[] = [];
  private inflight = new Map<string, Promise<void>>();
  private size: number;
  constructor(size: number) {
    this.size = size;
  }

  get busy() {
    return this.inflight.size > 0;
  }

  run(key: string, fn: () => Promise<void>): Promise<void> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = (async () => {
      if (this.active >= this.size) await new Promise<void>((r) => this.waiting.push(r));
      this.active++;
      try {
        await fn();
      } finally {
        this.active--;
        this.waiting.shift()?.();
      }
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

/** Posters are shrunk to this width for cards and title pages. Files up to POSTER_KEEP_BYTES are sent as they are. */
const POSTER_WIDTH = 600;
const POSTER_KEEP_BYTES = 150 * 1024;

const DIRECT_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm' };
const WEBM_VIDEO = new Set(['vp8', 'vp9', 'av1']);
const WEBM_AUDIO = new Set(['opus', 'vorbis']);
/** Codecs Apple's native HLS fMP4 player reliably decodes when stream-copied. */
const HLS_NATIVE_VIDEO = new Set(['h264', 'hevc']);
const HLS_NATIVE_AUDIO = new Set(['aac', 'ac3', 'eac3']);
/**
 * Codecs MSE fMP4 can stream-copy when the browser listed them in `vc`.
 * H.264 is universal; VP9 and AV1 are widely supported in desktop/Android Chrome and Firefox.
 * The client still gates copy with its own canPlayType list, so unsupported browsers keep re-encoding.
 */
const HLS_MSE_VIDEO = new Set(['h264', 'vp9', 'av1']);
const HLS_MSE_AUDIO = new Set(['aac']);

export type PlayTransport = 'direct' | 'hls-native' | 'hls-mse' | 'progressive';

interface PlaySession {
  id: string;
  itemId: number;
  itemPath: string;
  itemContainer: string | null;
  /** Paired device token that created this session, or null for local sessions. */
  ownerToken: string | null;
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
  pausedByThrottle: boolean;
  disposal?: Promise<void>;
  cacheFull?: boolean;
}

/** An HLS conversion nobody has asked for anything from in this long is stopped and its files deleted. */
const HLS_IDLE_MS = 45 * 60_000;
/** Direct-play tokens use no disk or CPU, so keep them alive for a long pause. */
const DIRECT_IDLE_MS = 4 * 60 * 60_000;
const HLS_FIRST_SEGMENT_MS = 60_000;
const HLS_CACHE_FULL = 'The temporary HLS cache is full. Try a lower quality or stop another stream.';
/** Keep ffmpeg paced ahead of playback so 3+ hour videos never thrash I/O or fill the temporary cache. */
const HLS_THROTTLE_HIGH_SEGMENTS = 45;
const HLS_THROTTLE_LOW_SEGMENTS = 20;
/**
 * Segments listed past the furthest one the player has asked for. ffmpeg's lead beyond this stays unlisted,
 * so the playlist grows by one segment each time the player takes one, even while ffmpeg is paused. A live
 * playlist that stops growing for 1.5 target durations breaks RFC 8216 section 6.2.1, and Apple's player
 * freezes on it. Must stay below HLS_THROTTLE_LOW_SEGMENTS so a paused ffmpeg always has unlisted segments left.
 */
const HLS_LIST_AHEAD_SEGMENTS = 15;
/** Segments kept behind the current playhead before rolling eviction trims watched segments. */
const HLS_KEEP_BEHIND_SEGMENTS = 15;
/** Soft per-session cache cap before rolling eviction trims watched segments on long videos. */
const HLS_SESSION_SOFT_CAP_BYTES = 512 * 1024 ** 2;

const BITRATE_BY_HEIGHT: [number, number][] = [
  [2160, 20000], [1440, 12000], [1080, 8000], [720, 4000], [480, 1800], [360, 1000], [0, 700],
];

const PLAY_MEDIA_FILE = /^(direct|master\.m3u8|index\.m3u8|init\.mp4|seg\d{5}\.m4s|stream)$/;
const HLS_MEDIA_FILE = /^(master\.m3u8|index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/;

export function isPlayMediaFile(file: string): boolean {
  return PLAY_MEDIA_FILE.test(file);
}

export function isHlsMediaFile(file: string): boolean {
  return HLS_MEDIA_FILE.test(file);
}

export class MediaService {
  private catalog: Catalog;
  private ff: FFmpeg;
  private store: ConfigStore;
  private jobs = new JobPool(3);
  /** Poster shrinking runs in the background, one at a time, so it never holds up playback jobs. */
  private posterJobs = new JobPool(1);
  private posterFailures = new Set<string>();
  readonly transcodes = new Set<ChildProcess>();
  /** Slots reserved across an await before the ffmpeg child is added to `transcodes`. */
  private pendingTranscodes = 0;
  private sessions = new Map<string, PlaySession>();
  private warnedHw = new Set<string>();
  private upscaleAvailable = false;
  private upscaleReason: string | null = null;
  private upscalePending: Promise<void> | null = null;
  private hlsReaper: NodeJS.Timeout;
  private hlsBudgetCheck?: NodeJS.Timeout;

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore) {
    this.catalog = catalog;
    this.ff = ff;
    this.store = store;
    // Conversions left behind when the server last stopped.
    fs.rmSync(store.path('cache', 'hls'), { recursive: true, force: true });
    void this.refreshUpscale();
    this.hlsReaper = setInterval(() => {
      const now = Date.now();
      for (const [id, sess] of this.sessions) {
        const ttl = sess.mode === 'direct' ? DIRECT_IDLE_MS : HLS_IDLE_MS;
        if (now - sess.lastUsed > ttl) void this.stopSession(id);
      }
    }, 60_000);
    this.hlsReaper.unref();
  }

  get busy() {
    const now = Date.now();
    // HLS/transcode sessions always count. Direct-play uses no ffmpeg, but a recently used token means a
    // tab is still watching — only long-abandoned direct sessions (no requests for HLS_IDLE_MS) stop
    // blocking idle restarts, instead of waiting out the multi-hour direct reaper.
    const playback = [...this.sessions.values()].some(
      (s) => s.mode !== 'direct' || now - s.lastUsed < HLS_IDLE_MS,
    );
    return playback || this.transcodes.size > 0 || this.pendingTranscodes > 0
      || this.jobs.busy || this.posterJobs.busy;
  }

  private transcodeSlotsFull() {
    return this.transcodes.size + this.pendingTranscodes >= this.store.config.maxTranscodes;
  }

  private takeTranscodeSlot() {
    if (this.transcodeSlotsFull()) return false;
    this.pendingTranscodes++;
    return true;
  }

  private releaseTranscodeSlot() {
    if (this.pendingTranscodes > 0) this.pendingTranscodes--;
  }

  private beginTranscode(child: ChildProcess) {
    this.transcodes.add(child);
    this.releaseTranscodeSlot();
  }

  private rejectTranscodeBusy(sess: PlaySession | null = null): never {
    const message = 'The server is already converting as many videos as it is allowed to. Try again when another stream stops.';
    if (sess) {
      sess.errorStatus = 503;
      sess.error = message;
    }
    throw new HttpError(503, message);
  }

  /** Re-run the libplacebo GPU probe and cache the result for synchronous playback decisions. */
  refreshUpscale(): Promise<void> {
    const p = this.ff.upscaleWorks().then(
      (res) => {
        this.upscaleAvailable = res.ok;
        this.upscaleReason = res.reason;
      },
      () => {
        this.upscaleAvailable = false;
        this.upscaleReason = 'ffmpeg lacks libplacebo';
      },
    );
    this.upscalePending = p;
    return p;
  }

  /** Wait for any in-flight upscale probe to settle, then return the current status. */
  async readyUpscaleStatus(): Promise<{ enabled: boolean; available: boolean; reason: string | null }> {
    if (this.upscalePending) await this.upscalePending;
    return this.upscaleStatus();
  }

  upscaleStatus(): { enabled: boolean; available: boolean; reason: string | null } {
    return {
      enabled: this.store.config.upscale,
      available: this.upscaleAvailable,
      reason: this.upscaleReason,
    };
  }

  item(id: number): ItemRow {
    const row = this.catalog.findItem(id);
    if (!row) throw new HttpError(404, 'That item is no longer in the library.');
    return row;
  }

  imageSource(id: number): ImageSource {
    const row = this.catalog.findImageSource(id);
    if (!row) throw new HttpError(404, 'That item is no longer in the library.');
    return row;
  }

  direct(req: IncomingMessage, res: ServerResponse, item: ItemRow) {
    this.ensureReadableFile(item);
    this.sendDirectFile(req, res, item.path, item.container);
  }

  /** Fail fast with an actionable message when a media file or its library folder is unreachable on disk. */
  private ensureReadableFile(item: Pick<ItemRow, 'path' | 'library_id'>) {
    try {
      fs.accessSync(item.path, fs.constants.R_OK);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new HttpError(403, 'Rubicon does not have permission to read this video file.');
      }
      const lib = this.catalog.getLibrary(item.library_id);
      const root = lib?.paths.find((p) => {
        const rel = path.relative(path.resolve(p), path.resolve(item.path));
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      });
      if (root && !fs.existsSync(root)) {
        throw new HttpError(503, 'The drive or folder for this library is not connected right now. Reconnect or mount it, then try again.');
      }
      throw new HttpError(404, 'This video file is no longer on disk. Rescan the library if it was moved or removed.');
    }
  }

  private sendDirectFile(req: IncomingMessage, res: ServerResponse, filePath: string, container: string | null) {
    const type = DIRECT_TYPES[container ?? ''] ?? 'application/octet-stream';
    sendFile(req, res, filePath, { type, cache: 'private, max-age=3600' });
  }

  /**
   * Verify a playback session token for cookie-free media requests (iOS AVPlayer, WKWebView, Android WebView).
   * Returns 'ok' when the session exists and its owning device (if paired) is still paired.
   */
  authorizePlaySession(sid: string, auth: Auth): 'ok' | 'missing' | 'revoked' {
    const sess = this.sessions.get(sid);
    if (!sess) return 'missing';
    if (sess.ownerToken && !auth.deviceForToken(sess.ownerToken)) {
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

  /**
   * Decide how a client should play an item. The client describes what it can decode:
   *   format        conversion output, MP4 by default
   *   vc / ac       codecs it plays (e.g. "h264,hevc" / "aac,mp3,opus")
   *   containers    containers it plays directly (e.g. "mp4,webm")
   *   audio / burn  chosen audio stream index / picture subtitle to burn in
   *   maxHeight, start, forceTranscode
   * The same inputs always give the same decision, so /plan and /transcode agree.
   */
  decide(item: ItemRow, q: URLSearchParams, hlsMode: 'native' | 'mse' = 'native') {
    const info = mediaInfo(item);
    const start = clamp(Number(q.get('start')) || 0, 0, Math.max(0, (item.duration ?? 0) - 1));
    const maxHeight = clamp(Math.round(Number(q.get('maxHeight')) || 1080), 144, 4320);
    const list = (k: string, dflt: string) => new Set((q.get(k) ?? dflt).split(',').map((s) => s.trim()).filter(Boolean));
    const videoCodecs = list('vc', 'h264');
    const audioCodecs = list('ac', 'aac,mp3');
    const containers = list('containers', '');
    const force = q.get('forceTranscode') === '1';
    const f = q.get('format');
    const format: TranscodeRequest['format'] = f === 'webm' || f === 'hls' ? f : 'mp4';

    const defaultAudio = info.audio.find((a) => a.default) ?? info.audio[0];
    const audioIdx = q.get('audio') ? Number(q.get('audio')) : null;
    const audio = audioIdx !== null ? info.audio.find((a) => a.index === audioIdx) : defaultAudio;
    if (audioIdx !== null && !audio) throw new HttpError(400, 'That audio track does not exist.');

    const burnKey = q.get('burn');
    const burn = burnKey ? info.subtitles.find((s) => s.key === burnKey && s.kind === 'bitmap' && !s.external) : undefined;
    if (burnKey && !burn) throw new HttpError(400, 'Only embedded picture-based subtitles can be burned in.');

    const v = info.video;
    if (!v) throw new HttpError(415, 'This file has no video stream.');
    const h264UnsupportedPixFmt =
      v.codec === 'h264' &&
      ((!!v.pixFmt && !/^yuvj?420p$/.test(v.pixFmt)) || (!!v.profile && /\b(10|4:2:2|4:4:4|422|444)\b/i.test(v.profile)));
    const videoOk = !!v.codec && videoCodecs.has(v.codec) && (v.height ?? 0) <= maxHeight && !h264UnsupportedPixFmt;
    const audioOk = !audio || (!!audio.codec && audioCodecs.has(audio.codec));

    const boxH = Math.min(1080, maxHeight);
    const boxW = Math.round((boxH * 16) / 9);
    const upscaleTo =
      this.store.config.upscale &&
      this.upscaleAvailable &&
      v.width &&
      v.height &&
      v.width < boxW &&
      v.height < boxH
        ? { width: boxW, height: boxH }
        : null;

    // Direct play streams the file untouched. Browsers ignore extra audio tracks, so only the first one qualifies.
    // Apple/mobile browsers also reject HEVC MP4s tagged as hev1 rather than hvc1; remuxing adds the hvc1 tag.
    const container = item.container ?? '';
    const hevcDirectUnsafe = v.codec === 'hevc' && v.codecTag?.toLowerCase() === 'hev1';
    const directContainer =
      (['mp4', 'm4v', 'mov'].includes(container) && containers.has('mp4') && !hevcDirectUnsafe) ||
      (container === 'webm' && containers.has('webm') && WEBM_VIDEO.has(v.codec ?? ''));
    const directAudio = !audio || audio.index === info.audio[0]?.index;
    const direct = !force && !burn && !upscaleTo && directContainer && videoOk && audioOk && directAudio;

    const hlsVideoAllowed = hlsMode === 'mse' ? HLS_MSE_VIDEO : HLS_NATIVE_VIDEO;
    const hlsAudioAllowed = hlsMode === 'mse' ? HLS_MSE_AUDIO : HLS_NATIVE_AUDIO;
    // Transport streams can seek into the middle of a GOP. Video copy then waits for
    // the next keyframe while audio starts at the seek point.
    const transportStreamSeek = start > 0 && ['ts', 'm2ts', 'mts'].includes(container);
    const copyVideo = !force && !burn && !upscaleTo && videoOk && !transportStreamSeek
      && (format !== 'webm' || WEBM_VIDEO.has(v.codec ?? ''))
      && (format !== 'hls' || hlsVideoAllowed.has(v.codec ?? ''));
    // With input seeking, copied audio keeps keyframe preroll that encoded video discards.
    const copyAudio = !force && audioOk && (!audio || !start || copyVideo)
      && (format !== 'webm' || !audio || WEBM_AUDIO.has(audio.codec ?? ''))
      && (format !== 'hls' || !audio || hlsAudioAllowed.has(audio.codec ?? ''));
    const target = upscaleTo ? boxH : Math.min(maxHeight, v.height ?? maxHeight);
    const videoKbps = BITRATE_BY_HEIGHT.find(([h]) => target >= h)![1];
    const needs: EncoderNeeds = {
      codec: format === 'webm' ? 'vp8' : 'h264',
      ...outputSize(v, { maxHeight, upscaleTo }),
      tenBit: is10Bit(v.pixFmt),
      burnSubtitles: !!burn,
      upscale: !!upscaleTo,
    };
    return {
      needs, direct, format, start, copyVideo, copyAudio, maxHeight, videoKbps, upscaleTo,
      videoStream: v.index,
      audioStream: audio?.index ?? null,
      burnSubtitle: burn ? Number(burn.key.slice(1)) : null,
      hevcTag: copyVideo && v.codec === 'hevc',
      aacAdtsToAsc: copyAudio && format !== 'webm' && audio?.codec === 'aac',
      hasAudio: !!audio,
      width: v.width,
      height: v.height,
      videoCodec: v.codec ?? null,
    };
  }

  /**
   * Create a tokenized playback session for web and mobile players.
   * Media URLs carry an unguessable 192-bit session ID so OS media engines (iOS AVPlayer,
   * WKWebView, Android WebView) never fail with 401 when they omit browser cookies.
   */
  async createPlaySession(item: ItemRow, opts: Partial<PlayRequest>, ownerToken: string | null) {
    this.ensureReadableFile(item);
    const transportPref = opts.transport ?? (opts.format === 'hls' ? 'hls-native' : 'progressive');
    const format: TranscodeRequest['format'] =
      opts.format ?? (transportPref === 'hls-native' || transportPref === 'hls-mse' ? 'hls' : 'mp4');
    const hlsMode = transportPref === 'hls-mse' ? 'mse' : 'native';

    const q = new URLSearchParams();
    q.set('format', format);
    if (opts.vc) q.set('vc', opts.vc.join(','));
    if (opts.ac) q.set('ac', opts.ac.join(','));
    q.set('containers', opts.noDirect ? '' : (opts.containers ?? []).join(','));
    if (opts.maxHeight) q.set('maxHeight', String(opts.maxHeight));
    if (opts.start) q.set('start', String(opts.start));
    if (opts.audio !== undefined && opts.audio !== null) q.set('audio', String(opts.audio));
    if (opts.burn) q.set('burn', opts.burn);
    if (opts.forceTranscode) q.set('forceTranscode', '1');

    const d = this.decide(item, q, hlsMode);
    const id = randomBytes(24).toString('base64url');

    if (d.direct) {
      const sess: PlaySession = {
        id,
        itemId: item.id,
        itemPath: item.path,
        itemContainer: item.container,
        ownerToken,
        mode: 'direct',
        transport: 'direct',
        width: d.width,
        height: d.height,
        duration: item.duration,
        videoKbps: d.videoKbps,
        request: null,
        dir: null,
        child: null,
        starting: null,
        hwAccelUsed: 'none',
        hwFallback: false,
        upscaleFallback: false,
        done: true,
        error: null,
        errorStatus: null,
        lastUsed: Date.now(),
        lastRequestedSegment: -1,
        prunedThrough: -1,
        pausedByThrottle: false,
      };
      this.sessions.set(id, sess);
      return {
        sessionId: id,
        mode: 'direct' as const,
        transport: 'direct' as const,
        url: `/api/play/${id}/direct`,
        statusUrl: `/api/play/${id}/status`,
        stopUrl: `/api/play/${id}`,
        start: 0,
        duration: item.duration ?? 0,
        copyVideo: true,
        copyAudio: true,
        mimeType: DIRECT_TYPES[item.container ?? ''] ?? 'video/mp4',
      };
    }

    const start = d.copyVideo ? await this.ff.keyframeAtOrBefore(item.path, d.start, d.videoStream) : d.start;
    const isHls = d.format === 'hls';
    const dir = isHls ? this.store.path('cache', 'hls', id) : null;
    const transport: Exclude<PlayTransport, 'direct'> = isHls ? (transportPref === 'hls-mse' ? 'hls-mse' : 'hls-native') : 'progressive';

    const sess: PlaySession = {
      id,
      itemId: item.id,
      itemPath: item.path,
      itemContainer: item.container,
      ownerToken,
      mode: 'transcode',
      transport,
      width: d.width,
      height: d.height,
      duration: item.duration,
      videoKbps: d.videoKbps,
      request: {
        input: item.path,
        format: d.format,
        hlsDir: dir ?? undefined,
        start,
        videoStream: d.videoStream,
        audioStream: d.audioStream,
        burnSubtitle: d.burnSubtitle,
        copyVideo: d.copyVideo,
        copyAudio: d.copyAudio,
        maxHeight: d.maxHeight,
        videoKbps: d.videoKbps,
        hevcTag: d.hevcTag,
        aacAdtsToAsc: d.aacAdtsToAsc,
        upscaleTo: d.upscaleTo,
        needs: d.needs,
      },
      dir,
      child: null,
      starting: null,
      hwAccelUsed: 'none',
      hwFallback: false,
      upscaleFallback: false,
      done: false,
      error: null,
      errorStatus: null,
      lastUsed: Date.now(),
      lastRequestedSegment: -1,
      prunedThrough: -1,
      pausedByThrottle: false,
    };
    this.sessions.set(id, sess);

    const url = transport === 'hls-native'
      ? `/api/play/${id}/master.m3u8`
      : transport === 'hls-mse'
        ? `/api/play/${id}/index.m3u8`
        : `/api/play/${id}/stream`;

    return {
      sessionId: id,
      mode: 'transcode' as const,
      transport,
      url,
      playlistUrl: isHls ? `/api/play/${id}/index.m3u8` : undefined,
      statusUrl: `/api/play/${id}/status`,
      stopUrl: `/api/play/${id}`,
      start,
      duration: item.duration ?? 0,
      copyVideo: d.copyVideo,
      copyAudio: d.copyAudio,
      mimeType: sessionMimeType(d),
    };
  }

  /** Legacy GET /api/items/:id/plan endpoint, kept for existing clients and CLI tools. */
  async plan(item: ItemRow, q: URLSearchParams, ownerToken: string | null = null) {
    this.ensureReadableFile(item);
    const d = this.decide(item, q);
    if (d.direct) return { mode: 'direct' as const, url: `/api/items/${item.id}/direct`, start: 0, copyVideo: true, copyAudio: true };
    // A copied video stream can only begin on a keyframe; report where it really starts.
    const start = d.copyVideo ? await this.ff.keyframeAtOrBefore(item.path, d.start, d.videoStream) : d.start;
    if (d.format === 'hls') {
      const id = randomBytes(24).toString('base64url');
      const dir = this.store.path('cache', 'hls', id);
      this.sessions.set(id, {
        id,
        itemId: item.id,
        itemPath: item.path,
        itemContainer: item.container,
        ownerToken,
        mode: 'transcode',
        transport: 'hls-native',
        width: d.width,
        height: d.height,
        duration: item.duration,
        videoKbps: d.videoKbps,
        request: {
          input: item.path,
          format: 'hls',
          hlsDir: dir,
          start,
          videoStream: d.videoStream,
          audioStream: d.audioStream,
          burnSubtitle: d.burnSubtitle,
          copyVideo: d.copyVideo,
          copyAudio: d.copyAudio,
          maxHeight: d.maxHeight,
          videoKbps: d.videoKbps,
          hevcTag: d.hevcTag,
          aacAdtsToAsc: d.aacAdtsToAsc,
          upscaleTo: d.upscaleTo,
          needs: d.needs,
        },
        dir,
        child: null,
        starting: null,
        hwAccelUsed: 'none',
        hwFallback: false,
        upscaleFallback: false,
        done: false,
        error: null,
        errorStatus: null,
        lastUsed: Date.now(),
        lastRequestedSegment: -1,
        prunedThrough: -1,
        pausedByThrottle: false,
      });
      return { mode: 'transcode' as const, url: `/api/hls/${id}/index.m3u8`, start, copyVideo: d.copyVideo, copyAudio: d.copyAudio };
    }
    const params = new URLSearchParams(q);
    params.set('start', String(start));
    return {
      mode: 'transcode' as const,
      url: `/api/items/${item.id}/transcode?${params}`,
      start,
      copyVideo: d.copyVideo,
      copyAudio: d.copyAudio,
    };
  }

  async transcode(req: IncomingMessage, res: ServerResponse, item: ItemRow, q: URLSearchParams) {
    if (q.get('format') === 'hls') throw new HttpError(400, 'Request HLS through the playback plan.');
    this.ensureReadableFile(item);
    const d = this.decide(item, q);
    const request: TranscodeRequest = {
      input: item.path,
      format: d.format,
      start: d.start,
      videoStream: d.videoStream,
      audioStream: d.audioStream,
      burnSubtitle: d.burnSubtitle,
      copyVideo: d.copyVideo,
      copyAudio: d.copyAudio,
      maxHeight: d.maxHeight,
      videoKbps: d.videoKbps,
      hevcTag: d.hevcTag,
      aacAdtsToAsc: d.aacAdtsToAsc,
      upscaleTo: d.upscaleTo,
      needs: d.needs,
    };
    await this.streamProgressive(req, res, item.id, request, null);
  }

  /**
   * Stream progressive MP4 or WebM. Waits for the first output bytes before committing HTTP 200,
   * and automatically falls back from hardware encoding to CPU if the hardware encoder fails on startup.
   */
  private async streamProgressive(
    req: IncomingMessage,
    res: ServerResponse,
    itemId: number,
    request: TranscodeRequest,
    sess: PlaySession | null,
  ) {
    const headers = {
      'Content-Type': `video/${request.format}`,
      'Cache-Control': 'no-store',
      'X-Transcode-Video': request.copyVideo ? 'copy' : 'encode',
      'X-Transcode-Audio': request.copyAudio ? 'copy' : 'encode',
    };
    if (req.method === 'HEAD') {
      if (this.transcodeSlotsFull()) this.rejectTranscodeBusy();
      res.writeHead(200, headers);
      res.end();
      return;
    }
    if (!this.takeTranscodeSlot()) this.rejectTranscodeBusy(sess);
    let encodeCfg: Config;
    try {
      encodeCfg = await this.encodeConfig(request);
    } catch (err) {
      this.releaseTranscodeSlot();
      throw err;
    }

    const runAttempt = (cfg: Config, activeReq: TranscodeRequest) => new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
      // The first attempt uses the slot taken above; a hardware/upscale retry needs a fresh one.
      if (this.pendingTranscodes === 0 && !this.takeTranscodeSlot()) {
        return resolve({ ok: false, error: 'The server is already converting as many videos as it is allowed to. Try again when another stream stops.' });
      }
      if (sess) sess.hwAccelUsed = cfg.hwAccel;
      let child: ChildProcess;
      try {
        child = this.ff.spawnStream(buildTranscodeArgs(activeReq, cfg));
      } catch (err) {
        this.releaseTranscodeSlot();
        return resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      this.beginTranscode(child);
      if (sess) sess.child = child;
      let stderr = '';
      let started = false;
      let settled = false;
      const done = (result: { ok: true } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      const stop = () => {
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      };
      res.once('close', stop);

      child.stdout!.once('data', (firstChunk: Buffer) => {
        if (res.destroyed) {
          stop();
          return done({ ok: true });
        }
        started = true;
        res.writeHead(200, headers);
        res.write(firstChunk);
        child.stdout!.pipe(res);
        done({ ok: true });
      });

      child.on('error', (err) => {
        this.transcodes.delete(child);
        res.off('close', stop);
        console.error(`[transcode] could not start ffmpeg: ${err.message}`);
        if (started) {
          if (!res.writableEnded) res.end();
        } else {
          done({ ok: false, error: `could not start ffmpeg: ${err.message}` });
        }
      });

      child.on('close', (code) => {
        this.transcodes.delete(child);
        res.off('close', stop);
        if (started) {
          if (code && code !== 255 && !res.destroyed) {
            console.error(`[transcode] ffmpeg exited with ${code} for item ${itemId}: ${stderr.replaceAll(activeReq.input, '<file>').trim()}`);
          }
          if (!res.writableEnded) res.end();
        } else if (res.destroyed) {
          done({ ok: true });
        } else {
          const detail = stderr.replaceAll(activeReq.input, '<file>').trim();
          done({ ok: false, error: `ffmpeg exited with ${code}: ${detail}` });
        }
      });
    });

    let activeReq = request;
    let result = await runAttempt(encodeCfg, activeReq);
    if (
      !result.ok &&
      activeReq.upscaleTo &&
      !res.destroyed &&
      fs.existsSync(activeReq.input)
    ) {
      console.error(`[transcode] upscaling failed for item ${itemId}; retrying without it.`);
      if (sess) sess.upscaleFallback = true;
      activeReq = { ...activeReq, upscaleTo: null };
      if (sess) sess.request = activeReq;
      result = await runAttempt(encodeCfg, activeReq);
    }
    if (
      !result.ok &&
      encodeCfg.hwAccel !== 'none' &&
      !res.destroyed &&
      fs.existsSync(activeReq.input)
    ) {
      console.error(`[transcode] ${encodeCfg.hwAccel} failed for item ${itemId}; retrying with processor.`);
      if (sess) sess.hwFallback = true;
      result = await runAttempt({ ...encodeCfg, hwAccel: 'none' }, activeReq);
    }
    if (!result.ok && !res.destroyed) {
      console.error(`[transcode] progressive conversion of item ${itemId} failed: ${result.error}`);
      if (sess) {
        sess.done = true;
        sess.errorStatus = 500;
        sess.error = 'The server could not convert this video. Check the server log for ffmpeg errors.';
      }
      throw new HttpError(500, 'The server could not convert this video. Check the server log for ffmpeg errors.');
    }
  }

  /** Settings for a conversion, with `hwAccel` set to the encoder that can do it on this computer. */
  private async encodeConfig(req: TranscodeRequest): Promise<Config> {
    const cfg = this.store.config;
    if (req.copyVideo) return { ...cfg, hwAccel: 'none' };
    const needs = req.needs ?? { codec: req.format === 'webm' ? 'vp8' : 'h264' };
    const encoder = await this.ff.pickEncoder(needs);
    if (encoder.id !== cfg.hwAccel && !this.warnedHw.has(cfg.hwAccel) && !(await this.ff.chosenEncoderWorks())) {
      this.warnedHw.add(cfg.hwAccel);
      console.error(`[transcode] The ${cfg.hwAccel} encoder is not available on this computer; converting with ${encoder.id === 'none' ? 'the processor' : encoder.id}.`);
    }
    return { ...cfg, hwAccel: encoder.id };
  }

  private startHlsProcess(sess: PlaySession, cfg: Config) {
    // ensureHlsReady holds a pending slot across encodeConfig(); retries take a fresh one here.
    if (this.pendingTranscodes === 0 && !this.takeTranscodeSlot()) this.rejectTranscodeBusy(sess);
    const dir = sess.dir!;
    const req = sess.request!;
    fs.mkdirSync(dir, { recursive: true });
    sess.hwAccelUsed = cfg.hwAccel;
    sess.done = false;
    sess.error = null;
    sess.errorStatus = null;
    sess.prunedThrough = -1;
    sess.pausedByThrottle = false;
    let child: ChildProcess;
    try {
      child = this.ff.spawnStream(buildTranscodeArgs(req, cfg));
    } catch (err) {
      this.releaseTranscodeSlot();
      throw err;
    }
    sess.child = child;
    this.beginTranscode(child);
    this.hlsBudgetCheck ??= setInterval(() => this.enforceHlsBudget(), 1000).unref();
    let stderr = '';
    child.stderr!.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString()).slice(-4000);
    });
    const finish = (error: string | null) => {
      this.transcodes.delete(child);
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
        text = fs.readFileSync(playlistPath, 'utf8');
      } catch {}
      if (
        (text.includes('#EXTINF') && fs.existsSync(initPath)) ||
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
        if (!this.takeTranscodeSlot()) this.rejectTranscodeBusy(sess);
        let cfg: Config;
        try {
          cfg = await this.encodeConfig(sess.request!);
        } catch (err) {
          this.releaseTranscodeSlot();
          throw err;
        }
        if (!this.sessions.has(sess.id) || sess.disposal) {
          this.releaseTranscodeSlot();
          return;
        }
        this.startHlsProcess(sess, cfg);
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
          fs.existsSync(sess.request!.input)
        ) {
          console.error(`[transcode] upscaling failed for item ${sess.itemId}; retrying without it.`);
          sess.upscaleFallback = true;
          sess.request = { ...sess.request!, upscaleTo: null };
          sess.child = null;
          try {
            fs.rmSync(sess.dir!, { recursive: true, force: true });
          } catch {}
          this.startHlsProcess(sess, cfg);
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
          fs.existsSync(sess.request!.input)
        ) {
          console.error(`[transcode] ${cfg.hwAccel} failed for item ${sess.itemId}; retrying with processor.`);
          sess.hwFallback = true;
          sess.child = null;
          try {
            fs.rmSync(sess.dir!, { recursive: true, force: true });
          } catch {}
          this.startHlsProcess(sess, { ...cfg, hwAccel: 'none' });
          await this.waitForFirstHlsSegment(sess, Date.now() + HLS_FIRST_SEGMENT_MS);
        }
        this.enforceHlsBudget();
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
      text = fs.readFileSync(playlistPath, 'utf8');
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

  private buildMasterPlaylist(sess: PlaySession): string {
    const initPath = path.join(sess.dir!, 'init.mp4');
    let codecs: string[] = [];
    try {
      codecs = extractInitCodecs(fs.readFileSync(initPath)).codecs;
    } catch {}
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

  private scanSessionDir(dir: string): { bytes: number; maxSegment: number; segments: { idx: number; name: string; size: number }[] } | null {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return null;
    }
    let bytes = 0;
    let maxSegment = -1;
    const segments: { idx: number; name: string; size: number }[] = [];
    for (const name of names) {
      const size = fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
      bytes += size;
      const m = /^seg(\d{5})\.m4s$/.exec(name);
      if (m) {
        const idx = Number(m[1]);
        if (idx > maxSegment) maxSegment = idx;
        segments.push({ idx, name, size });
      }
    }
    return { bytes, maxSegment, segments };
  }

  /**
   * Pace ffmpeg ahead of playback on POSIX so multi-hour conversions never flood the disk or starve
   * the player for I/O. Resumes immediately whenever the viewer catches up to the low-water mark.
   */
  private updateThrottle(sess: PlaySession, maxProduced?: number) {
    if (process.platform === 'win32') return;
    if (!sess.dir || !sess.child || sess.done || sess.disposal || sess.child.exitCode !== null) return;
    const highest = maxProduced ?? this.scanSessionDir(sess.dir)?.maxSegment ?? -1;
    if (highest < 0) return;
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

  /** Delete already-watched HLS segments behind the playhead so 3+ hour streams run in bounded disk space. */
  private pruneWatchedSegments(sess: PlaySession, keepBehind: number, segments?: { idx: number; name: string; size: number }[]): number {
    if (!sess.dir || sess.lastRequestedSegment < keepBehind) return 0;
    const cutoff = sess.lastRequestedSegment - keepBehind;
    if (cutoff <= sess.prunedThrough) return 0;
    const list = segments ?? this.scanSessionDir(sess.dir)?.segments ?? [];
    let freed = 0;
    let maxPruned = sess.prunedThrough;
    for (const seg of list) {
      if (seg.idx > cutoff) continue;
      try {
        fs.rmSync(path.join(sess.dir, seg.name), { force: true });
        freed += seg.size;
        if (seg.idx > maxPruned) maxPruned = seg.idx;
      } catch {}
    }
    sess.prunedThrough = maxPruned;
    return freed;
  }

  private enforceHlsBudget() {
    const limit = this.store.config.maxHlsCacheBytes;
    const softCap = Math.min(HLS_SESSION_SOFT_CAP_BYTES, Math.floor(limit * 0.5));
    const active: { sess: PlaySession; bytes: number; segments: { idx: number; name: string; size: number }[] }[] = [];
    let total = 0;
    for (const sess of this.sessions.values()) {
      if (!sess.dir || sess.disposal) continue;
      if (!sess.child && !sess.done) continue;
      const scan = this.scanSessionDir(sess.dir);
      if (!scan) continue;
      this.updateThrottle(sess, scan.maxSegment);
      let { bytes, segments } = scan;
      if (bytes > softCap && sess.lastRequestedSegment >= HLS_KEEP_BEHIND_SEGMENTS) {
        const freed = this.pruneWatchedSegments(sess, HLS_KEEP_BEHIND_SEGMENTS, segments);
        if (freed > 0) {
          bytes = Math.max(0, bytes - freed);
          segments = segments.filter((s) => s.idx > sess.prunedThrough);
        }
      }
      total += bytes;
      active.push({ sess, bytes, segments });
    }
    if (total <= limit) return;
    // Before aborting any stream, aggressively prune already-watched segments down to 2 behind the playhead.
    for (const entry of active) {
      const freed = this.pruneWatchedSegments(entry.sess, 2, entry.segments);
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

  /** Stop the 1s HLS cache scanner once no HLS session still has a cache directory. */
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
    sess.lastUsed = Date.now();

    if (file === 'direct') {
      if (sess.mode !== 'direct') throw new HttpError(404, 'That stream has ended.');
      return this.sendDirectFile(req, res, sess.itemPath, sess.itemContainer);
    }

    if (file === 'stream') {
      if (sess.transport !== 'progressive' || !sess.request) throw new HttpError(404, 'That stream has ended.');
      return this.streamProgressive(req, res, sess.itemId, sess.request, sess);
    }

    return this.serveHlsSessionFile(req, res, sess, file);
  }

  /** Serve a file of a legacy /api/hls/:sid/:file session. */
  async hlsFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    const sess = this.sessions.get(id);
    if (!sess || !isHlsMediaFile(file)) throw new HttpError(404, 'That stream has ended.');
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
          this.updateThrottle(sess);
        }
      }
      const p = path.join(sess.dir, file);
      return sendFile(req, res, p, { type: 'video/mp4', cache: 'private, max-age=3600' });
    }

    const headers = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    const raw = await this.ensureHlsReady(sess);
    const body = file === 'master.m3u8' ? this.buildMasterPlaylist(sess) : this.formatEventPlaylist(sess, raw);
    res.writeHead(200, headers);
    res.end(body);
  }

  /** Diagnostic status for a playback session, so the client can surface real server errors instead of guessing. */
  playStatus(id: string): PlayStatus {
    const sess = this.sessions.get(id);
    if (!sess) throw new HttpError(404, 'That stream has ended.');
    sess.lastUsed = Date.now();
    let segmentsReady = 0;
    if (sess.dir) {
      try {
        for (const name of fs.readdirSync(sess.dir)) {
          if (/^seg\d{5}\.m4s$/.test(name)) segmentsReady++;
        }
      } catch {}
    }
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

  async stopHls(id: string) {
    return this.stopSession(id);
  }

  async subtitle(req: IncomingMessage, res: ServerResponse, item: ItemRow, key: string) {
    const track = mediaInfo(item).subtitles.find((s) => s.key === key);
    if (!track || track.kind !== 'text') throw new HttpError(404, 'That subtitle track is not available as text.');
    const out = this.store.path('cache', 'subs', `${item.id}-${key}-${item.mtime}.vtt`);
    if (!fs.existsSync(out)) {
      let input = item.path;
      let stream: number | null = Number(key.slice(1));
      if (track.external) {
        input = parseExternalSubs(item.external_subs)[stream].path;
        stream = null;
      }
      try {
        await this.jobs.run(out, () => this.ff.toWebVtt(input, stream, out));
      } catch (err) {
        throw new HttpError(500, (err as Error).message);
      }
    }
    sendFile(req, res, out, { type: 'text/vtt; charset=utf-8', cache: 'private, max-age=86400' });
  }

  async itemImage(req: IncomingMessage, res: ServerResponse, item: ImageSource) {
    if (item.poster_path && this.poster(req, res, item.poster_path)) return;
    const out = this.store.path('cache', 'thumbs', `item-${item.id}-${item.mtime}.jpg`);
    if (!fs.existsSync(out)) {
      if (!fs.existsSync(item.path)) throw new HttpError(404, 'No image for this item.');
      const at = item.duration ? Math.min(item.duration * 0.2, 600) : 5;
      try {
        await this.jobs.run(out, () => this.ff.thumbnail(item.path, at, out));
      } catch (err) {
        console.error(`[thumbnail] item ${item.id}: ${(err as Error).message.replaceAll(item.path, '<file>')}`);
        throw new HttpError(404, 'No image for this item.');
      }
    }
    sendFile(req, res, out, { cache: 'private, max-age=86400' });
  }

  async seriesImage(req: IncomingMessage, res: ServerResponse, seriesId: number) {
    const s = this.catalog.findSeriesImageSource(seriesId);
    if (!s) throw new HttpError(404, 'Series not found.');
    if (s.posterPath && this.poster(req, res, s.posterPath)) return;
    const first = s.firstEpisode;
    if (!first) throw new HttpError(404, 'No image for this series.');
    return this.itemImage(req, res, first);
  }

  /**
   * Send a poster, preferring a cached copy shrunk to card size: poster files are often several megabytes,
   * which makes a page of cards slow on phones and remote connections. The first request gets the original
   * while the small copy is made in the background. Returns false when the file is gone.
   */
  private poster(req: IncomingMessage, res: ServerResponse, file: string): boolean {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
      if (!st.isFile()) return false;
    } catch {
      return false;
    }
    const cache = { cache: 'private, max-age=86400' };
    if (st.size <= POSTER_KEEP_BYTES) {
      sendFile(req, res, file, cache);
      return true;
    }
    // Named by a hash so cache file names don't reveal the library's folder names.
    const key = createHash('sha1').update(file).digest('hex').slice(0, 16);
    const out = this.store.path('cache', 'posters', `${key}-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}.jpg`);
    if (fs.existsSync(out)) {
      sendFile(req, res, out, cache);
      return true;
    }
    if (!this.posterFailures.has(out)) {
      this.posterJobs.run(out, () => this.ff.resizeImage(file, out, POSTER_WIDTH)).catch(() => this.posterFailures.add(out));
    }
    sendFile(req, res, file, cache);
    return true;
  }

  async stopAll() {
    clearInterval(this.hlsReaper);
    const sessionChildren = new Set([...this.sessions.values()].map((sess) => sess.child));
    for (const c of this.transcodes) if (!sessionChildren.has(c)) c.kill('SIGKILL');
    await Promise.all([...this.sessions.keys()].map((id) => this.stopSession(id)));
  }
}

/** The size a picture has once converted: shrunk to fit `maxHeight`, or enlarged to fit the upscale box. */
function outputSize(
  v: { width: number | null; height: number | null },
  req: Pick<TranscodeRequest, 'maxHeight' | 'upscaleTo'>,
): { width: number | null; height: number | null } {
  if (!v.width || !v.height) return { width: null, height: null };
  if (req.upscaleTo) {
    const scale = Math.min(req.upscaleTo.width / v.width, req.upscaleTo.height / v.height);
    return { width: Math.max(2, Math.floor((v.width * scale) / 2) * 2), height: Math.max(2, Math.floor((v.height * scale) / 2) * 2) };
  }
  const h = Math.min(v.height, req.maxHeight);
  return { width: Math.max(2, Math.round((v.width * h) / v.height / 2) * 2), height: Math.max(2, Math.floor(h / 2) * 2) };
}

/** Whether an ffmpeg pixel format has more than 8 bits per channel (yuv420p10le, p010le, gbrp12be). */
function is10Bit(pixFmt: string | null): boolean {
  return /(p|gray)0?1[0246](le|be)?$/.test(pixFmt ?? '');
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Fallback MIME for MSE before the init segment is parsed. When video is stream-copied, match the
 * source codec so a failed init parse does not open an H.264 SourceBuffer for AV1/VP9/HEVC.
 * Re-encodes always land on H.264 (or VP8 for WebM).
 */
function sessionMimeType(d: { format: string; copyVideo: boolean; hasAudio: boolean; videoCodec: string | null }) {
  if (d.format === 'webm') return 'video/webm; codecs="vp8, opus"';
  const video = d.copyVideo
    ? ({ av1: 'av01.0.08M.08', vp9: 'vp09.00.40.08', hevc: 'hvc1.1.6.L120.90' } as Record<string, string>)[d.videoCodec ?? '']
      ?? 'avc1.640029'
    : 'avc1.640029';
  return d.hasAudio ? `video/mp4; codecs="${video}, mp4a.40.2"` : `video/mp4; codecs="${video}"`;
}

/**
 * Normalize an ffmpeg HLS playlist for playback. When old watched segments have been pruned on a long
 * stream, strips them from the front, bumps EXT-X-MEDIA-SEQUENCE, and drops PLAYLIST-TYPE:EVENT so
 * the playlist stays valid RFC 8216 across multi-hour playback. Segments after listThrough are left out
 * (and with them EXT-X-ENDLIST) until the player gets closer.
 */
export function formatHlsPlaylist(raw: string, opts: { copyVideo: boolean; prunedThrough: number; listThrough?: number }): string {
  let text = raw.replace(/\r\n/g, '\n');
  if (opts.listThrough !== undefined) text = listSegmentsThrough(text, opts.listThrough);
  if (!text.includes('#EXT-X-ENDLIST')) {
    const minTarget = opts.copyVideo ? 12 : HLS_SEGMENT_SECONDS + 2;
    text = text.replace(/#EXT-X-TARGETDURATION:(\d+)/, (_, n) => `#EXT-X-TARGETDURATION:${Math.max(Number(n), minTarget)}`);
  }
  if (opts.prunedThrough >= 0) {
    const lines = text.split('\n');
    const header: string[] = [];
    const body: string[] = [];
    let pending: string[] = [];
    let inBody = false;
    let firstKeptIdx: number | null = null;
    for (const line of lines) {
      if (line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
        inBody = true;
        pending.push(line);
      } else if (inBody && line && !line.startsWith('#')) {
        const m = /^seg(\d{5})\.m4s$/.exec(line.trim());
        const idx = m ? Number(m[1]) : Infinity;
        if (idx > opts.prunedThrough) {
          if (firstKeptIdx === null && Number.isFinite(idx)) firstKeptIdx = idx;
          body.push(...pending, line);
        }
        pending = [];
      } else if (inBody && line === '#EXT-X-ENDLIST') {
        body.push(line);
      } else if (!inBody) {
        if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) continue;
        header.push(line);
      }
    }
    const seq = firstKeptIdx ?? (opts.prunedThrough + 1);
    const outHeader = header.map((l) => (l.startsWith('#EXT-X-MEDIA-SEQUENCE:') ? `#EXT-X-MEDIA-SEQUENCE:${seq}` : l));
    if (!outHeader.some((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))) {
      outHeader.push(`#EXT-X-MEDIA-SEQUENCE:${seq}`);
    }
    text = [...outHeader, ...body, ''].join('\n');
  }
  if (!text.includes('#EXT-X-START:')) {
    text = text.replace(/^#EXTM3U\n/, '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0\n');
  }
  return text;
}

/** Drop segments numbered after `last`, with their tags. A playlist cut short is no longer complete, so it loses EXT-X-ENDLIST. */
function listSegmentsThrough(text: string, last: number): string {
  const out: string[] = [];
  let pending: string[] = [];
  let cut = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      pending.push(line);
    } else if (pending.length && line && !line.startsWith('#')) {
      const m = /^seg(\d{5})\.m4s$/.exec(line.trim());
      if (cut || (m && Number(m[1]) > last)) cut = true;
      else out.push(...pending, line);
      pending = [];
    } else if (line === '#EXT-X-ENDLIST' && cut) {
      continue;
    } else {
      out.push(...pending, line);
      pending = [];
    }
  }
  return out.join('\n');
}
