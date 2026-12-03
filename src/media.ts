import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { ConfigStore } from './config.ts';
import type { ItemRow } from './db.ts';
import { BITMAP_SUB_CODECS, TEXT_SUB_CODECS, buildTranscodeArgs, type FFmpeg, type ProbeStream, type TranscodeRequest } from './ffmpeg.ts';
import { HttpError, sendFile } from './http.ts';

export interface AudioTrack {
  index: number;
  codec: string | null;
  channels: number | null;
  language: string | null;
  title: string | null;
  default: boolean;
}

export interface SubtitleTrack {
  key: string;
  /** text tracks are delivered as WebVTT; bitmap tracks can only be burned into the video. */
  kind: 'text' | 'bitmap';
  codec: string | null;
  language: string | null;
  title: string | null;
  forced: boolean;
  default: boolean;
  external: boolean;
}

export function mediaInfo(item: ItemRow) {
  const probe = item.probe_json ? (JSON.parse(item.probe_json) as { streams: ProbeStream[] }) : { streams: [] };
  const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio: AudioTrack[] = probe.streams
    .filter((s) => s.codec_type === 'audio')
    .map((s) => ({
      index: s.index,
      codec: s.codec_name ?? null,
      channels: s.channels ?? null,
      language: s.tags?.language ?? null,
      title: s.tags?.title ?? null,
      default: !!s.disposition?.default,
    }));
  const subtitles: SubtitleTrack[] = [];
  for (const s of probe.streams.filter((s) => s.codec_type === 'subtitle')) {
    const codec = s.codec_name ?? '';
    const kind = TEXT_SUB_CODECS.has(codec) ? 'text' : BITMAP_SUB_CODECS.has(codec) ? 'bitmap' : null;
    if (!kind) continue;
    subtitles.push({
      key: `s${s.index}`,
      kind,
      codec,
      language: s.tags?.language ?? null,
      title: s.tags?.title ?? null,
      forced: !!s.disposition?.forced,
      default: !!s.disposition?.default,
      external: false,
    });
  }
  const ext = JSON.parse(item.external_subs || '[]') as { path: string; lang: string | null; forced: boolean; format: string }[];
  ext.forEach((x, i) =>
    subtitles.push({ key: `x${i}`, kind: 'text', codec: x.format, language: x.lang, title: null, forced: x.forced, default: false, external: true }),
  );
  return {
    container: item.container,
    duration: item.duration,
    size: item.size,
    bitrate: item.bitrate,
    video: video
      ? { codec: video.codec_name ?? null, profile: video.profile ?? null, width: video.width ?? null, height: video.height ?? null, pixFmt: video.pix_fmt ?? null }
      : null,
    audio,
    subtitles,
  };
}

/** Limits concurrent ffmpeg helper jobs (thumbnails, subtitle extraction) and dedupes identical ones. */
class JobPool {
  private active = 0;
  private waiting: (() => void)[] = [];
  private inflight = new Map<string, Promise<void>>();
  private size: number;
  constructor(size: number) {
    this.size = size;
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

/** The columns serving an item's picture needs. */
type ImageSource = Pick<ItemRow, 'id' | 'path' | 'mtime' | 'duration' | 'poster_path'>;
const IMAGE_COLS = 'id, path, mtime, duration, poster_path';

/** Posters are shrunk to this width for cards and title pages. Files up to POSTER_KEEP_BYTES are sent as they are. */
const POSTER_WIDTH = 600;
const POSTER_KEEP_BYTES = 150 * 1024;

const DIRECT_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm' };
const WEBM_VIDEO = new Set(['vp8', 'vp9', 'av1']);
const WEBM_AUDIO = new Set(['opus', 'vorbis']);

interface HlsSession {
  dir: string;
  request: TranscodeRequest;
  itemId: number;
  child: ChildProcess | null;
  done: boolean;
  error: string | null;
  lastUsed: number;
  disposal?: Promise<void>;
  cacheFull?: boolean;
}
/** An HLS conversion nobody has asked for anything from in this long is stopped and its files deleted. */
const HLS_IDLE_MS = 15 * 60_000;
const HLS_FIRST_SEGMENT_MS = 60_000;
const HLS_CACHE_FULL = 'The temporary HLS cache is full. Try a lower quality or stop another stream.';

const BITRATE_BY_HEIGHT: [number, number][] = [
  [2160, 20000], [1440, 12000], [1080, 8000], [720, 4000], [480, 1800], [360, 1000], [0, 700],
];

export class MediaService {
  private db: DatabaseSync;
  private ff: FFmpeg;
  private store: ConfigStore;
  private jobs = new JobPool(3);
  /** Poster shrinking runs in the background, one at a time, so it never holds up playback jobs. */
  private posterJobs = new JobPool(1);
  private posterFailures = new Set<string>();
  readonly transcodes = new Set<ChildProcess>();
  private hls = new Map<string, HlsSession>();
  private hlsReaper: NodeJS.Timeout;
  private hlsBudgetCheck: NodeJS.Timeout;

  constructor(db: DatabaseSync, ff: FFmpeg, store: ConfigStore) {
    this.db = db;
    this.ff = ff;
    this.store = store;
    // Conversions left behind when the server last stopped.
    fs.rmSync(store.path('cache', 'hls'), { recursive: true, force: true });
    this.hlsReaper = setInterval(() => {
      for (const [id, sess] of this.hls) if (Date.now() - sess.lastUsed > HLS_IDLE_MS) this.stopHls(id);
    }, 60_000);
    this.hlsReaper.unref();
    this.hlsBudgetCheck = setInterval(() => this.enforceHlsBudget(), 1000).unref();
  }

  item(id: number): ItemRow {
    const row = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined;
    if (!row) throw new HttpError(404, 'That item is no longer in the library.');
    return row;
  }

  imageSource(id: number): ImageSource {
    const row = this.db.prepare(`SELECT ${IMAGE_COLS} FROM items WHERE id = ?`).get(id) as ImageSource | undefined;
    if (!row) throw new HttpError(404, 'That item is no longer in the library.');
    return row;
  }

  direct(req: IncomingMessage, res: ServerResponse, item: ItemRow) {
    const type = DIRECT_TYPES[item.container ?? ''] ?? 'application/octet-stream';
    sendFile(req, res, item.path, { type, cache: 'private, max-age=3600' });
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
  decide(item: ItemRow, q: URLSearchParams) {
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
    const tenBit = /10|12/.test(v.pixFmt ?? '');
    const videoOk = !!v.codec && videoCodecs.has(v.codec) && (v.height ?? 0) <= maxHeight && !(v.codec === 'h264' && tenBit);
    const audioOk = !audio || (!!audio.codec && audioCodecs.has(audio.codec));

    // Direct play streams the file untouched. Browsers ignore extra audio tracks, so only the first one qualifies.
    const container = item.container ?? '';
    const directContainer =
      (['mp4', 'm4v', 'mov'].includes(container) && containers.has('mp4')) ||
      (container === 'webm' && containers.has('webm') && WEBM_VIDEO.has(v.codec ?? ''));
    const directAudio = !audio || audio.index === info.audio[0]?.index;
    const direct = !force && !burn && directContainer && videoOk && audioOk && directAudio;

    const copyVideo = !force && !burn && videoOk && (format !== 'webm' || WEBM_VIDEO.has(v.codec ?? ''));
    const copyAudio = audioOk && (format !== 'webm' || !audio || WEBM_AUDIO.has(audio.codec ?? ''));
    const target = Math.min(maxHeight, v.height ?? maxHeight);
    const videoKbps = BITRATE_BY_HEIGHT.find(([h]) => target >= h)![1];
    return {
      direct, format, start, copyVideo, copyAudio, maxHeight, videoKbps,
      audioStream: audio?.index ?? null,
      burnSubtitle: burn ? Number(burn.key.slice(1)) : null,
      hevcTag: copyVideo && v.codec === 'hevc',
    };
  }

  async plan(item: ItemRow, q: URLSearchParams) {
    const d = this.decide(item, q);
    if (d.direct) return { mode: 'direct' as const, url: `/api/items/${item.id}/direct`, start: 0, copyVideo: true, copyAudio: true };
    // A copied video stream can only begin on a keyframe; report where it really starts.
    const start = d.copyVideo ? await this.ff.keyframeAtOrBefore(item.path, d.start) : d.start;
    if (d.format === 'hls') {
      const id = randomUUID();
      const dir = this.store.path('cache', 'hls', id);
      this.hls.set(id, {
        dir, request: { input: item.path, ...d, start, hlsDir: dir }, itemId: item.id,
        child: null, done: false, error: null, lastUsed: Date.now(),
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

  transcode(req: IncomingMessage, res: ServerResponse, item: ItemRow, q: URLSearchParams) {
    if (q.get('format') === 'hls') throw new HttpError(400, 'Request HLS through the playback plan.');
    if (this.transcodes.size >= this.store.config.maxTranscodes) {
      throw new HttpError(503, 'The server is already converting as many videos as it is allowed to. Try again when another stream stops.');
    }
    const d = this.decide(item, q);
    const { copyVideo, copyAudio } = d;
    const headers = {
      'Content-Type': `video/${d.format}`,
      'Cache-Control': 'no-store',
      'X-Transcode-Video': copyVideo ? 'copy' : 'encode',
      'X-Transcode-Audio': copyAudio ? 'copy' : 'encode',
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    const args = buildTranscodeArgs({ input: item.path, ...d }, this.store.config);

    const child = this.ff.spawnStream(args);
    this.transcodes.add(child);
    let stderr = '';
    child.stderr!.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const stop = () => {
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    };
    child.on('error', (err) => {
      this.transcodes.delete(child);
      console.error(`[transcode] could not start ffmpeg: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end();
    });
    child.on('close', (code) => {
      this.transcodes.delete(child);
      if (code && code !== 255 && !res.destroyed) console.error(`[transcode] ffmpeg exited with ${code} for item ${item.id}: ${stderr.replaceAll(item.path, '<file>').trim()}`);
      res.end();
    });
    res.on('close', stop);

    res.writeHead(200, headers);
    child.stdout!.pipe(res);
  }

  /**
   * Start converting to HLS in a folder of its own. Apple's browsers (Safari, and every iPhone browser, which
   * all use Apple's engine) only play a progressive stream the server can answer byte-range requests for, which
   * a conversion in progress can't do. HLS gives them a playlist of finished segments instead.
   */
  private startHls(sess: HlsSession) {
    if (this.transcodes.size >= this.store.config.maxTranscodes) {
      throw new HttpError(503, 'The server is already converting as many videos as it is allowed to. Try again when another stream stops.');
    }
    fs.mkdirSync(sess.dir, { recursive: true });
    const child = this.ff.spawnStream(buildTranscodeArgs(sess.request, this.store.config));
    sess.child = child;
    this.transcodes.add(child);
    let stderr = '';
    child.stderr!.on('data', (b: Buffer) => {
      stderr = (stderr + b.toString()).slice(-4000);
    });
    const finish = (error: string | null) => {
      this.transcodes.delete(child);
      sess.done = true;
      sess.error = error;
      if (error) console.error(`[transcode] HLS conversion of item ${sess.itemId} failed: ${error}`);
    };
    child.on('error', (err) => finish(`could not start ffmpeg: ${err.message}`));
    child.on('close', (code, signal) => {
      if (sess.done) return;
      finish(code && !signal ? `ffmpeg exited with ${code}: ${stderr.replaceAll(sess.request.input, '<file>').trim()}` : null);
    });
  }

  private enforceHlsBudget() {
    const sessions: { sess: HlsSession; bytes: number }[] = [];
    let total = 0;
    for (const sess of this.hls.values()) {
      if (!sess.child || sess.disposal) continue;
      let bytes = 0;
      try {
        for (const name of fs.readdirSync(sess.dir)) {
          bytes += fs.statSync(path.join(sess.dir, name), { throwIfNoEntry: false })?.size ?? 0;
        }
      } catch {
        // The conversion directory can be removed while stopping.
        continue;
      }
      total += bytes;
      sessions.push({ sess, bytes });
    }
    const limit = this.store.config.maxHlsCacheBytes;
    if (total <= limit) return;
    // Free the most space per cancelled stream. Count unfinished segment files too.
    sessions.sort((a, b) => b.bytes - a.bytes);
    for (const { sess, bytes } of sessions) {
      sess.cacheFull = true;
      void this.disposeHlsFiles(sess);
      total -= bytes;
      if (total <= limit) break;
    }
  }

  private disposeHlsFiles(sess: HlsSession): Promise<void> {
    return sess.disposal ??= (async () => {
      const child = sess.child;
      if (!child) return;
      if (!sess.done) {
        await new Promise<void>((resolve) => {
          child.once('close', () => resolve());
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
        });
      }
      try {
        await fs.promises.rm(sess.dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        console.error('[transcode] Could not remove temporary HLS files.');
      }
    })();
  }

  /** Serve a file of an HLS conversion: its playlist, init segment or a media segment. */
  async hlsFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    const sess = this.hls.get(id);
    if (!sess || !/^(index\.m3u8|init\.mp4|seg\d{5}\.m4s)$/.test(file)) throw new HttpError(404, 'That stream has ended.');
    if (sess.cacheFull) throw new HttpError(507, HLS_CACHE_FULL);
    sess.lastUsed = Date.now();
    const p = path.join(sess.dir, file);
    if (file !== 'index.m3u8') return sendFile(req, res, p, { type: 'video/mp4', cache: 'private, max-age=3600' });

    const headers = { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    const starting = !sess.child;
    if (starting) this.startHls(sess);

    // The first segment takes a moment to appear. Hold the first request until there is something to play.
    const deadline = Date.now() + HLS_FIRST_SEGMENT_MS;
    let text = '';
    for (;;) {
      try {
        text = fs.readFileSync(p, 'utf8');
      } catch {}
      if (text.includes('#EXTINF') || !this.hls.has(id) || sess.cacheFull || sess.done || Date.now() > deadline || res.destroyed) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!this.hls.has(id)) throw new HttpError(404, 'That stream has ended.');
    if (starting) this.enforceHlsBudget();
    if (sess.cacheFull) throw new HttpError(507, HLS_CACHE_FULL);
    if (!text.includes('#EXTINF')) {
      throw new HttpError(500, sess.error ? 'The server could not convert this video. Check the server log for ffmpeg errors.' : 'The conversion is taking too long to start.');
    }
    // Until it is finished the playlist has no end, and Safari would treat it as live and join near the end.
    text = text.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n');
    res.writeHead(200, headers);
    res.end(text);
  }

  async stopHls(id: string) {
    const sess = this.hls.get(id);
    if (!sess) return;
    this.hls.delete(id);
    await this.disposeHlsFiles(sess);
  }

  async subtitle(req: IncomingMessage, res: ServerResponse, item: ItemRow, key: string) {
    const track = mediaInfo(item).subtitles.find((s) => s.key === key);
    if (!track || track.kind !== 'text') throw new HttpError(404, 'That subtitle track is not available as text.');
    const out = this.store.path('cache', 'subs', `${item.id}-${key}-${item.mtime}.vtt`);
    if (!fs.existsSync(out)) {
      let input = item.path;
      let stream: number | null = Number(key.slice(1));
      if (track.external) {
        const ext = JSON.parse(item.external_subs)[stream] as { path: string };
        input = ext.path;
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
    const s = this.db.prepare('SELECT poster_path FROM series WHERE id = ?').get(seriesId) as { poster_path: string | null } | undefined;
    if (!s) throw new HttpError(404, 'Series not found.');
    if (s.poster_path && this.poster(req, res, s.poster_path)) return;
    const first = this.db
      .prepare(`SELECT ${IMAGE_COLS} FROM items WHERE series_id = ? ORDER BY season IS NULL, season, episode, sort_title LIMIT 1`)
      .get(seriesId) as ImageSource | undefined;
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
    clearInterval(this.hlsBudgetCheck);
    const hlsChildren = new Set([...this.hls.values()].map((sess) => sess.child));
    for (const c of this.transcodes) if (!hlsChildren.has(c)) c.kill('SIGKILL');
    await Promise.all([...this.hls.keys()].map((id) => this.stopHls(id)));
  }
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}
