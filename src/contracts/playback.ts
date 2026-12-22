import { array, body, boolean, flag, known, looseNumber, maybe, number, nullable, numeric, object, oneOf, optional, string, union, type Infer } from './schema.ts';

/** How a converted stream is delivered. */
const CONVERTED_TRANSPORTS = ['hls-native', 'hls-mse', 'progressive'] as const;
const UPSCALE_PRESETS = ['balanced', 'sharp', 'cinematic', 'anime'] as const;

export const playRequest = body({
  /** Preferred delivery when conversion is needed. */
  transport: known(CONVERTED_TRANSPORTS, undefined),
  format: maybe(known(['hls', 'mp4', 'webm'], 'mp4')),
  /** Video codecs, audio codecs and containers the client plays. */
  vc: maybe(array(string)),
  ac: maybe(array(string)),
  containers: maybe(array(string)),
  /** Stream index of the audio track. */
  audio: maybe(numeric),
  /** Key of a picture subtitle track to draw into the video. */
  burn: maybe(string),
  maxHeight: looseNumber,
  /** Seconds. */
  start: looseNumber,
  noDirect: flag,
  forceTranscode: flag,
  /** Optional per-session server-side GPU upscaling overrides. */
  upscale: maybe(boolean),
  upscalePreset: known(UPSCALE_PRESETS, undefined),
  upscaleTarget: maybe(oneOf(1080, 1440, 2160)),
});

const PLAY_WORK = ['direct', 'remux', 'audioConvert', 'videoConvert'] as const;

const session = {
  sessionId: string,
  work: oneOf(...PLAY_WORK),
  reasons: array(string),
  url: string,
  statusUrl: string,
  stopUrl: string,
  /** Where the stream begins, in seconds. A player adds this to a converted stream's own clock. */
  start: number,
  /** Seconds, or 0 when unknown. */
  duration: number,
  copyVideo: boolean,
  copyAudio: boolean,
  mimeType: string,
};
export const playSession = union(
  object({ ...session, mode: oneOf('direct'), transport: oneOf('direct') }),
  object({ ...session, mode: oneOf('transcode'), transport: oneOf(...CONVERTED_TRANSPORTS), playlistUrl: optional(string) }),
);

export const playStatus = object({
  state: oneOf('idle', 'starting', 'ready', 'done', 'error'),
  mode: oneOf('direct', 'transcode'),
  transport: oneOf('direct', ...CONVERTED_TRANSPORTS),
  hwAccel: oneOf('none', 'nvenc', 'qsv', 'vaapi', 'amf', 'videotoolbox'),
  /** The graphics encoder failed, so the processor took over. */
  hwFallback: boolean,
  upscaleFallback: boolean,
  segmentsReady: number,
  /** Number of the last segment already deleted, or -1. */
  prunedThrough: number,
  throttled: boolean,
  done: boolean,
  /** A message for the viewer. */
  error: nullable(string),
  errorStatus: nullable(number),
});

/** The older way to play, which names its files by item. */
export const plan = object({
  mode: oneOf('direct', 'transcode'),
  work: oneOf(...PLAY_WORK),
  reasons: array(string),
  url: string,
  start: number,
  copyVideo: boolean,
  copyAudio: boolean,
});

/** Seconds. The duration is only used for files whose own length is unknown. */
export const progressRequest = body({ position: looseNumber, duration: looseNumber });
/** `position` is where to resume: 0 once watched. */
export const progress = object({ watched: boolean, position: number });

export const watchedRequest = body({ watched: flag });
export const watched = object({ watched: boolean });

/** Leaving `season` out means the whole show; null means episodes without a season. */
export const seriesWatchedRequest = body({ watched: flag, season: optional(nullable(numeric)) });
export const seriesWatched = object({ watched: boolean, count: number });

export type PlayRequest = Infer<typeof playRequest>;
export type PlayStatus = Infer<typeof playStatus>;
