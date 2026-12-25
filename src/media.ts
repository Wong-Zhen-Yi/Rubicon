import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Auth } from './auth.ts';
import type { Catalog, ImageSource } from './catalog.ts';
import type { ConfigStore, UpscalePreset, UpscaleTarget } from './config.ts';
import type { PlayRequest } from './contracts/index.ts';
import type { ItemRow, ModelRow } from './db.ts';
import type { FFmpeg, TranscodeRequest } from './ffmpeg.ts';
import { HttpError, sendFile } from './http.ts';
import type { Locks } from './lock.ts';
import { Artwork, JobPool } from './media/artwork.ts';
import { CaptionSetup } from './media/caption-setup.ts';
import { Captions } from './media/captions.ts';
import { decide, DIRECT_TYPES, sessionMimeType, transcodeRequest, type PlayTransport } from './media/decision.ts';
import { ModelArt } from './media/models.ts';
import { ModelThumbs, type ModelPrewarmAuth, type ModelThumbOptions } from './media/model-thumbs.ts';
import { PhotoArt } from './media/photos.ts';
import { MediaProbe } from './media/probe.ts';
import { PlaySessions, sendDirectFile, type SessionLockContext } from './media/sessions.ts';
import { Transcoder } from './media/transcoder.ts';

export { formatHlsPlaylist } from './media/playlist.ts';
export { isHlsMediaFile, isPlayMediaFile } from './media/sessions.ts';

const MAX_CHAPTER_CACHE = 500;

export interface UpscaleOverrides {
  upscale?: boolean;
  upscalePreset?: UpscalePreset;
  upscaleTarget?: UpscaleTarget;
}

/** What the API routes call to play things. The work is done by the parts in src/media/. */
export class MediaService {
  private catalog: Catalog;
  private ff: FFmpeg;
  private locks?: Locks;
  private probe: MediaProbe;
  private transcoder: Transcoder;
  private sessions: PlaySessions;
  private artwork: Artwork;
  private chapterJobs = new JobPool(2);
  private chapterCache = new Map<string, { start: number; title: string | null }[]>();
  readonly photos: PhotoArt;
  readonly models: ModelArt;
  readonly modelThumbs: ModelThumbs;
  readonly captions: Captions;
  readonly captionSetup: CaptionSetup;

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore, locks?: Locks, prewarm?: ModelPrewarmAuth, coversMayRun?: ModelThumbOptions['mayRun'], quiet?: () => boolean) {
    this.catalog = catalog;
    this.ff = ff;
    this.locks = locks;
    this.probe = new MediaProbe(catalog, ff, store);
    this.transcoder = new Transcoder(ff, store);
    this.sessions = new PlaySessions(ff, store, this.transcoder, locks);
    this.artwork = new Artwork(catalog, ff, store, locks);
    this.photos = new PhotoArt(ff, store);
    this.models = new ModelArt(ff, store, locks, quiet);
    this.modelThumbs = new ModelThumbs(catalog, this.models, locks, prewarm, () => this.transcoder.busy, { mayRun: coversMayRun });
    this.captions = new Captions(catalog, ff, store, locks, quiet);
    this.captionSetup = new CaptionSetup(store, () => this.captions.schedule());
  }

  get transcodes() {
    return this.transcoder.transcodes;
  }

  activity(auth: Auth) {
    return {
      sessions: this.sessions.activity(auth), previews: this.artwork.previews, photos: this.photos.count, models: this.models.count,
      modelThumbs: this.modelThumbs.activity, captions: this.captions.activity,
    };
  }

  /** Someone is pairing a device: stop the heavy background work in progress. It carries on afterwards. */
  yieldToPairing() {
    this.modelThumbs.yieldToUser();
    this.captions.yieldToPairing();
  }

  pauseBackground(paused: boolean) {
    this.artwork.paused = this.captions.paused = this.modelThumbs.paused = paused;
    if (!paused) {
      this.captions.schedule();
      this.modelThumbs.schedule();
    }
  }

  get busy() {
    return this.sessions.busy || this.transcoder.busy || this.artwork.busy || this.photos.busy || this.models.busy || this.captionSetup.busy;
  }

  refreshUpscale() {
    return this.probe.refreshUpscale();
  }

  resetUpscale() {
    this.probe.resetUpscale();
  }

  readyUpscaleStatus() {
    return this.probe.readyUpscaleStatus();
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

  private photo(id: number) {
    const row = this.catalog.findPhoto(id);
    if (!row) throw new HttpError(404, 'That photo is no longer in the library.');
    return row;
  }

  photoThumb(req: IncomingMessage, res: ServerResponse, id: number, size: 's' | 'm', versioned = true) {
    return this.photos.thumb(req, res, this.photo(id), size, versioned);
  }

  photoFull(req: IncomingMessage, res: ServerResponse, id: number, download = false) {
    return this.photos.full(req, res, this.photo(id), download);
  }

  model(id: number): ModelRow {
    const row = this.catalog.findModel(id);
    if (!row) throw new HttpError(404, 'That model is no longer in the library.');
    return row;
  }

  frame(req: IncomingMessage, res: ServerResponse, id: number, slot: number) {
    return this.artwork.frame(req, res, this.imageSource(id), slot);
  }

  async chapters(id: number) {
    const item = this.item(id);
    const key = `${item.id}:${item.mtime}`;
    const cached = this.chapterCache.get(key);
    if (cached) {
      this.chapterCache.delete(key);
      this.chapterCache.set(key, cached);
      return cached;
    }
    await this.chapterJobs.run(key, async () => {
      if (this.chapterCache.has(key)) return;
      const result = await this.ff.chapters(item.path);
      if (this.chapterCache.size >= MAX_CHAPTER_CACHE) {
        const oldest = this.chapterCache.keys().next().value;
        if (oldest !== undefined) this.chapterCache.delete(oldest);
      }
      this.chapterCache.set(key, result);
    });
    return this.chapterCache.get(key) ?? [];
  }

  async direct(req: IncomingMessage, res: ServerResponse, item: ItemRow) {
    await this.probe.ensureReadableFileAsync(item);
    const cache = this.locks?.isLocked(item.path, item.library_id) ? 'no-store' : undefined;
    return sendDirectFile(req, res, item.path, item.container, cache);
  }

  authorizePlaySession(sid: string, auth: Auth) {
    return this.sessions.authorize(sid, auth);
  }

  revokeOwner(ownerToken: string) {
    return this.sessions.revokeOwner(ownerToken);
  }

  stopHiddenSessions(owner: string, token?: string) {
    return this.sessions.stopHiddenSessions(owner, token);
  }

  pruneCaches() {
    const collectIds = () => this.catalog.listItemIds();
    const validItemIds = this.locks ? this.locks.unscoped(collectIds) : collectIds();
    return this.artwork.pruneCache(validItemIds);
  }

  private upscaleDecisionOptions(overrides?: UpscaleOverrides) {
    const available = this.probe.upscaleStatus().available;
    const enabled = overrides?.upscale !== undefined
      ? Boolean(overrides.upscale && available)
      : this.probe.upscale;
    return {
      enabled,
      preset: overrides?.upscalePreset ?? this.probe.upscalePreset,
      target: overrides?.upscaleTarget ?? this.probe.upscaleTarget,
    };
  }

  private upscaleOverridesFromQuery(q: URLSearchParams): UpscaleOverrides {
    const rawUpscale = q.get('upscale');
    const upscale = rawUpscale === '1' || rawUpscale === 'true' ? true
      : rawUpscale === '0' || rawUpscale === 'false' ? false
        : undefined;
    const rawPreset = q.get('upscalePreset');
    const upscalePreset = rawPreset === 'balanced' || rawPreset === 'sharp' || rawPreset === 'cinematic' || rawPreset === 'anime'
      ? rawPreset
      : undefined;
    const rawTarget = Number(q.get('upscaleTarget'));
    const upscaleTarget = rawTarget === 1080 || rawTarget === 1440 || rawTarget === 2160 ? rawTarget : undefined;
    return { upscale, upscalePreset, upscaleTarget };
  }

  private transcodeExtra() {
    return {
      shaderCacheDir: this.probe.placeboCacheDir,
      shadersAvailable: this.probe.upscaleShaders,
    };
  }

  decide(item: ItemRow, q: URLSearchParams, hlsMode: 'native' | 'mse' = 'native', overrides?: UpscaleOverrides) {
    return decide(item, q, hlsMode, this.upscaleDecisionOptions(overrides));
  }

  /**
   * Create a tokenized playback session for web and mobile players.
   * Media URLs carry an unguessable 192-bit session ID so OS media engines (iOS AVPlayer,
   * WKWebView, Android WebView) never fail with 401 when they omit browser cookies.
   */
  async createPlaySession(
    item: ItemRow,
    opts: Partial<PlayRequest>,
    ownerToken: string | null,
    lockCtx?: SessionLockContext,
  ) {
    await this.probe.ensureReadableFileAsync(item);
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

    const d = this.decide(item, q, hlsMode, {
      upscale: opts.upscale,
      upscalePreset: opts.upscalePreset,
      upscaleTarget: opts.upscaleTarget,
    });
    const id = this.sessions.newId();

    if (d.direct) {
      this.sessions.add(id, item, d, ownerToken, 'direct', null, lockCtx);
      return {
        sessionId: id,
        mode: 'direct' as const,
        work: d.work,
        reasons: d.reasons,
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
    const transport: Exclude<PlayTransport, 'direct'> = isHls ? (transportPref === 'hls-mse' ? 'hls-mse' : 'hls-native') : 'progressive';
    this.sessions.add(
      id,
      item,
      d,
      ownerToken,
      transport,
      transcodeRequest(item, d, start, isHls ? this.sessions.hlsDir(id) : undefined, this.transcodeExtra()),
      lockCtx,
    );

    const url = transport === 'hls-native'
      ? `/api/play/${id}/master.m3u8`
      : transport === 'hls-mse'
        ? `/api/play/${id}/index.m3u8`
        : `/api/play/${id}/stream`;

    return {
      sessionId: id,
      mode: 'transcode' as const,
      work: d.work,
      reasons: d.reasons,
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
  async plan(item: ItemRow, q: URLSearchParams, ownerToken: string | null = null, lockCtx?: SessionLockContext) {
    await this.probe.ensureReadableFileAsync(item);
    const d = this.decide(item, q, 'native', this.upscaleOverridesFromQuery(q));
    if (d.direct) {
      return { mode: 'direct' as const, work: d.work, reasons: d.reasons, url: `/api/items/${item.id}/direct`, start: 0, copyVideo: true, copyAudio: true };
    }
    // A copied video stream can only begin on a keyframe; report where it really starts.
    const start = d.copyVideo ? await this.ff.keyframeAtOrBefore(item.path, d.start, d.videoStream) : d.start;
    if (d.format === 'hls') {
      const id = this.sessions.newId();
      this.sessions.add(
        id,
        item,
        d,
        ownerToken,
        'hls-native',
        transcodeRequest(item, d, start, this.sessions.hlsDir(id), this.transcodeExtra()),
        lockCtx,
      );
      return { mode: 'transcode' as const, work: d.work, reasons: d.reasons, url: `/api/hls/${id}/index.m3u8`, start, copyVideo: d.copyVideo, copyAudio: d.copyAudio };
    }
    const params = new URLSearchParams(q);
    params.set('start', String(start));
    return {
      mode: 'transcode' as const,
      work: d.work,
      reasons: d.reasons,
      url: `/api/items/${item.id}/transcode?${params}`,
      start,
      copyVideo: d.copyVideo,
      copyAudio: d.copyAudio,
    };
  }

  async transcode(req: IncomingMessage, res: ServerResponse, item: ItemRow, q: URLSearchParams) {
    if (q.get('format') === 'hls') throw new HttpError(400, 'Request HLS through the playback plan.');
    await this.probe.ensureReadableFileAsync(item);
    const d = this.decide(item, q, 'native', this.upscaleOverridesFromQuery(q));
    await this.transcoder.streamProgressive(req, res, item.id, transcodeRequest(item, d, d.start, undefined, this.transcodeExtra()), null);
  }

  playFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    return this.sessions.playFile(req, res, id, file);
  }

  hlsFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    return this.sessions.hlsFile(req, res, id, file);
  }

  playStatus(id: string, req?: IncomingMessage) {
    return this.sessions.playStatus(id, req);
  }

  stopSession(id: string) {
    return this.sessions.stopSession(id);
  }

  stopHls(id: string) {
    return this.sessions.stopSession(id);
  }

  subtitle(req: IncomingMessage, res: ServerResponse, item: ItemRow, key: string) {
    if (key === 'auto') {
      const file = this.captions.readyFile(item);
      if (!file) throw new HttpError(404, 'Automatic captions are not ready.');
      return sendFile(req, res, file, { type: 'text/vtt; charset=utf-8', cache: 'private, no-cache' });
    }
    return this.artwork.subtitle(req, res, item, key);
  }

  itemImage(req: IncomingMessage, res: ServerResponse, item: ImageSource, animated = false) {
    return this.artwork.itemImage(req, res, item, animated);
  }

  seriesImage(req: IncomingMessage, res: ServerResponse, seriesId: number, animated = false) {
    return this.artwork.seriesImage(req, res, seriesId, animated);
  }

  stopAll() {
    return Promise.all([this.sessions.stopAll(), this.captions.stop(), this.captionSetup.stop(), this.modelThumbs.stop()]);
  }
}
