import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Auth } from './auth.ts';
import type { Catalog, ImageSource } from './catalog.ts';
import type { ConfigStore } from './config.ts';
import type { PlayRequest } from './contracts/index.ts';
import type { ItemRow, ModelRow } from './db.ts';
import type { FFmpeg, TranscodeRequest } from './ffmpeg.ts';
import { HttpError, sendFile } from './http.ts';
import { Artwork } from './media/artwork.ts';
import { CaptionSetup } from './media/caption-setup.ts';
import { Captions } from './media/captions.ts';
import { decide, DIRECT_TYPES, sessionMimeType, transcodeRequest, type PlayTransport } from './media/decision.ts';
import { ModelArt } from './media/models.ts';
import { PhotoArt } from './media/photos.ts';
import { MediaProbe } from './media/probe.ts';
import { PlaySessions, sendDirectFile } from './media/sessions.ts';
import { Transcoder } from './media/transcoder.ts';

export { formatHlsPlaylist } from './media/playlist.ts';
export { isHlsMediaFile, isPlayMediaFile } from './media/sessions.ts';

/** What the API routes call to play things. The work is done by the parts in src/media/. */
export class MediaService {
  private catalog: Catalog;
  private ff: FFmpeg;
  private probe: MediaProbe;
  private transcoder: Transcoder;
  private sessions: PlaySessions;
  private artwork: Artwork;
  readonly photos: PhotoArt;
  readonly models: ModelArt;
  readonly captions: Captions;
  readonly captionSetup: CaptionSetup;

  constructor(catalog: Catalog, ff: FFmpeg, store: ConfigStore) {
    this.catalog = catalog;
    this.ff = ff;
    this.probe = new MediaProbe(catalog, ff, store);
    this.transcoder = new Transcoder(ff, store);
    this.sessions = new PlaySessions(ff, store, this.transcoder);
    this.artwork = new Artwork(catalog, ff, store);
    this.photos = new PhotoArt(ff, store);
    this.models = new ModelArt(ff, store);
    this.captions = new Captions(catalog, ff, store);
    this.captionSetup = new CaptionSetup(store, () => this.captions.schedule());
    void this.refreshUpscale();
  }

  get transcodes() {
    return this.transcoder.transcodes;
  }

  activity(auth: Auth) {
    return {
      sessions: this.sessions.activity(auth), previews: this.artwork.previews, photos: this.photos.count, models: this.models.count, captions: this.captions.activity,
    };
  }

  pauseBackground(paused: boolean) {
    this.artwork.paused = this.captions.paused = paused;
    if (!paused) this.captions.schedule();
  }

  get busy() {
    return this.sessions.busy || this.transcoder.busy || this.artwork.busy || this.photos.busy || this.models.busy || this.captionSetup.busy;
  }

  refreshUpscale() {
    return this.probe.refreshUpscale();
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

  chapters(id: number) {
    return this.ff.chapters(this.item(id).path);
  }

  direct(req: IncomingMessage, res: ServerResponse, item: ItemRow) {
    this.probe.ensureReadableFile(item);
    sendDirectFile(req, res, item.path, item.container);
  }

  authorizePlaySession(sid: string, auth: Auth) {
    return this.sessions.authorize(sid, auth);
  }

  revokeOwner(ownerToken: string) {
    return this.sessions.revokeOwner(ownerToken);
  }

  decide(item: ItemRow, q: URLSearchParams, hlsMode: 'native' | 'mse' = 'native') {
    return decide(item, q, hlsMode, this.probe.upscale);
  }

  /**
   * Create a tokenized playback session for web and mobile players.
   * Media URLs carry an unguessable 192-bit session ID so OS media engines (iOS AVPlayer,
   * WKWebView, Android WebView) never fail with 401 when they omit browser cookies.
   */
  async createPlaySession(item: ItemRow, opts: Partial<PlayRequest>, ownerToken: string | null) {
    this.probe.ensureReadableFile(item);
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
    const id = this.sessions.newId();

    if (d.direct) {
      this.sessions.add(id, item, d, ownerToken, 'direct', null);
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
    this.sessions.add(id, item, d, ownerToken, transport, transcodeRequest(item, d, start, isHls ? this.sessions.hlsDir(id) : undefined));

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
  async plan(item: ItemRow, q: URLSearchParams, ownerToken: string | null = null) {
    this.probe.ensureReadableFile(item);
    const d = this.decide(item, q);
    if (d.direct) {
      return { mode: 'direct' as const, work: d.work, reasons: d.reasons, url: `/api/items/${item.id}/direct`, start: 0, copyVideo: true, copyAudio: true };
    }
    // A copied video stream can only begin on a keyframe; report where it really starts.
    const start = d.copyVideo ? await this.ff.keyframeAtOrBefore(item.path, d.start, d.videoStream) : d.start;
    if (d.format === 'hls') {
      const id = this.sessions.newId();
      this.sessions.add(id, item, d, ownerToken, 'hls-native', transcodeRequest(item, d, start, this.sessions.hlsDir(id)));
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
    this.probe.ensureReadableFile(item);
    const d = this.decide(item, q);
    await this.transcoder.streamProgressive(req, res, item.id, transcodeRequest(item, d, d.start), null);
  }

  playFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    return this.sessions.playFile(req, res, id, file);
  }

  hlsFile(req: IncomingMessage, res: ServerResponse, id: string, file: string) {
    return this.sessions.hlsFile(req, res, id, file);
  }

  playStatus(id: string) {
    return this.sessions.playStatus(id);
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
    return Promise.all([this.sessions.stopAll(), this.captions.stop(), this.captionSetup.stop()]);
  }
}
