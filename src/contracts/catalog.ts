import { array, boolean, nullable, number, object, oneOf, optional, string, union, type Infer } from './schema.ts';

export const libraryInfo = object({
  id: number,
  name: string,
  type: oneOf('movies', 'shows'),
  lastScanAt: nullable(number),
  paths: array(string),
});

export const libraryListItem = object({
  id: number,
  name: string,
  type: oneOf('movies', 'shows'),
  lastScanAt: nullable(number),
  paths: array(string),
  count: number,
});

export const libraries = array(libraryListItem);

export const itemSummary = object({
  id: number,
  kind: oneOf('movie', 'episode'),
  libraryId: number,
  title: string,
  originalTitle: nullable(string),
  year: nullable(number),
  seriesId: nullable(number),
  seriesTitle: nullable(string),
  season: nullable(number),
  episode: nullable(number),
  duration: nullable(number),
  height: nullable(number),
  languages: array(string),
  hdr: boolean,
  hasSubs: boolean,
  size: number,
  addedAt: number,
  image: string,
  position: number,
  watched: boolean,
  lastWatchedAt: nullable(number),
});

export const seriesSummary = object({
  id: number,
  libraryId: number,
  title: string,
  originalTitle: nullable(string),
  year: nullable(number),
  episodes: number,
  seasons: number,
  watched: number,
  addedAt: number,
  lastWatchedAt: nullable(number),
  image: string,
});

export const libraryBrowse = union(
  object({ library: libraryInfo, items: array(itemSummary) }),
  object({ library: libraryInfo, series: array(seriesSummary) }),
);

export const seriesDetail = object({
  series: object({
    id: number,
    libraryId: number,
    libraryName: nullable(string),
    title: string,
    originalTitle: nullable(string),
    year: nullable(number),
    image: string,
  }),
  episodes: array(itemSummary),
  nextUp: nullable(itemSummary),
});

const audioTrack = object({
  index: number,
  codec: nullable(string),
  channels: nullable(number),
  language: nullable(string),
  title: nullable(string),
  default: boolean,
});

const subtitleTrack = object({
  key: string,
  kind: oneOf('text', 'bitmap'),
  codec: nullable(string),
  language: nullable(string),
  title: nullable(string),
  forced: boolean,
  default: boolean,
  external: boolean,
});

const mediaInfo = object({
  container: nullable(string),
  duration: nullable(number),
  size: number,
  bitrate: nullable(number),
  video: nullable(object({
    index: number,
    codec: nullable(string),
    codecTag: nullable(string),
    profile: nullable(string),
    level: nullable(number),
    width: nullable(number),
    height: nullable(number),
    pixFmt: nullable(string),
    hdr: boolean,
  })),
  audio: array(audioTrack),
  subtitles: array(subtitleTrack),
});

export const itemDetail = object({
  autoCaptions: optional(oneOf('pending', 'unavailable')),
  id: number,
  kind: oneOf('movie', 'episode'),
  libraryId: number,
  title: string,
  originalTitle: nullable(string),
  year: nullable(number),
  seriesId: nullable(number),
  seriesTitle: nullable(string),
  season: nullable(number),
  episode: nullable(number),
  duration: nullable(number),
  height: nullable(number),
  languages: array(string),
  hdr: boolean,
  hasSubs: boolean,
  size: number,
  addedAt: number,
  image: string,
  position: number,
  watched: boolean,
  lastWatchedAt: nullable(number),
  libraryName: nullable(string),
  fileName: string,
  path: optional(string),
  media: mediaInfo,
  next: nullable(itemSummary),
  previous: nullable(itemSummary),
});

export const home = object({
  continueWatching: array(itemSummary),
  nextUp: array(itemSummary),
  recent: array(libraryBrowse),
});

export const searchResult = object({
  movies: array(itemSummary),
  series: array(seriesSummary),
  episodes: array(itemSummary),
});

export const rootScan = object({
  libraryId: number,
  root: string,
  state: oneOf('online', 'offline', 'partial', 'confirmationRequired'),
  lastAttemptAt: number,
  lastSuccessAt: nullable(number),
  added: number,
  updated: number,
  removed: number,
  retained: number,
  reason: nullable(string),
});

export const scanStatus = object({
  running: boolean,
  libraryId: nullable(number),
  libraryName: nullable(string),
  found: number,
  processed: number,
  added: number,
  removed: number,
  errors: array(string),
  roots: array(rootScan),
  startedAt: nullable(number),
  finishedAt: nullable(number),
});

export type HomeResponse = Infer<typeof home>;
export type SearchResponse = Infer<typeof searchResult>;
export type ScanStatusResponse = Infer<typeof scanStatus>;
