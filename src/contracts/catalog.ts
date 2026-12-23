import { array, body, boolean, flag, nullable, number, object, oneOf, optional, string, union, type Infer } from './schema.ts';

export const libraryInfo = object({
  id: number,
  name: string,
  type: oneOf('movies', 'shows', 'photos', 'models'),
  lastScanAt: nullable(number),
  paths: array(string),
  /** Photos and 3D model libraries: every drive of the server's computer instead of `paths`. */
  wholeComputer: boolean,
  /** Present and true when it's left out of the side bar, Home, Search and Watchlist on every device. */
  hidden: optional(boolean),
});

export const libraryListItem = object({
  id: number,
  name: string,
  type: oneOf('movies', 'shows', 'photos', 'models'),
  lastScanAt: nullable(number),
  paths: array(string),
  wholeComputer: boolean,
  /** Movies, shows, photos or 3D models. */
  count: number,
  /** Present and true only when this library is PIN-locked and currently unlocked on this device. */
  locked: optional(boolean),
  /** Present and true when it's left out of the side bar, Home, Search and Watchlist on every device. */
  hidden: optional(boolean),
});

export const libraries = array(libraryListItem);

export const libraryHiddenRequest = body({ hidden: flag });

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

export const albumCoverRequest = body({ modelId: nullable(number) });
export const albumPinRequest = body({ pinned: flag });
export const albumTagsRequest = body({ tags: array(string) });
export const albumTagsResponse = object({ tags: array(string) });
export const albumHiddenRequest = body({ hidden: flag });

export const albumSummary = object({
  id: number,
  libraryId: number,
  name: string,
  /** Folder names between the library folder and the album's own. */
  crumbs: array(string),
  count: number,
  cover: nullable(string),
  /** Photos: when they were taken. 3D models: when their files last changed. */
  firstShotAt: nullable(number),
  lastShotAt: nullable(number),
  /** 3D models only: bytes its model files take up together. */
  size: optional(number),
  /** 3D models only: distinct file formats present in this folder (sorted). */
  formats: optional(array(string)),
  /** 3D models only: ID and file name of the model chosen as cover. */
  coverModelId: optional(nullable(number)),
  coverName: optional(nullable(string)),
  /** 3D models only: true when the cover model was chosen manually. */
  coverOverride: optional(boolean),
  /** 3D models only: number of tiny helper files (< 100 KB) in this folder. */
  helperCount: optional(number),
  /** 3D models only: size in bytes of the largest file in this folder. */
  maxSize: optional(number),
  /** 3D models only: custom tags attached to this folder. */
  tags: optional(array(string)),
  /** 3D models only: true when pinned/starred by the user. */
  pinned: optional(boolean),
  /** 3D models only: true when muted/hidden from the default library view. */
  hidden: optional(boolean),
});

export const photoSummary = object({
  id: number,
  albumId: number,
  name: string,
  width: nullable(number),
  height: nullable(number),
  takenAt: nullable(number),
  shotAt: number,
  size: number,
  format: string,
  thumb: string,
  full: string,
});

export const allPhotos = object({
  count: number,
  cover: nullable(string),
  firstShotAt: nullable(number),
  lastShotAt: nullable(number),
});

export const modelSummary = object({
  id: number,
  albumId: number,
  name: string,
  format: string,
  size: number,
  changedAt: number,
  thumb: string,
  /** What the viewer loads: the file, or the glTF the server's Blender makes of a .blend file. */
  view: string,
});
export const allModels = object({
  count: number,
  size: number,
  cover: nullable(string),
});
export const libraryBrowse = union(
  object({ library: libraryInfo, items: array(itemSummary) }),
  object({ library: libraryInfo, series: array(seriesSummary) }),
  object({ library: libraryInfo, allPhotos, albums: array(albumSummary) }),
  object({ library: libraryInfo, allModels, albums: array(albumSummary) }),
);

/** Home's shelf for each library: its newest titles, or its newest photos. */
export const libraryRecent = union(
  object({ library: libraryInfo, items: array(itemSummary) }),
  object({ library: libraryInfo, series: array(seriesSummary) }),
  object({ library: libraryInfo, photos: array(photoSummary) }),
  object({ library: libraryInfo, models: array(modelSummary) }),
);

/** An album's photos, or its 3D models. */
export const albumPage = union(
  object({ album: albumSummary, total: number, offset: number, photos: array(photoSummary) }),
  object({ album: albumSummary, total: number, offset: number, models: array(modelSummary) }),
);
export const allPhotosPage = object({ library: libraryInfo, total: number, offset: number, photos: array(photoSummary) });

export const photoDetail = object({
  id: number,
  albumId: number,
  name: string,
  width: nullable(number),
  height: nullable(number),
  takenAt: nullable(number),
  shotAt: number,
  size: number,
  format: string,
  thumb: string,
  full: string,
  libraryId: number,
  albumName: string,
  camera: nullable(string),
  /** Only for the computer running the server. */
  path: optional(string),
  previous: nullable(number),
  next: nullable(number),
  previousMtime: optional(nullable(number)),
  nextMtime: optional(nullable(number)),
  /** Where it sits in the album or library being stepped through, from 0. */
  index: number,
  total: number,
});

export const allModelsPage = object({ library: libraryInfo, total: number, offset: number, models: array(modelSummary) });
export const modelDetail = object({
  id: number,
  albumId: number,
  name: string,
  format: string,
  size: number,
  changedAt: number,
  thumb: string,
  view: string,
  libraryId: number,
  albumName: string,
  /** Only for the computer running the server. */
  path: optional(string),
  previous: nullable(number),
  next: nullable(number),
  index: number,
  total: number,
  /** False for a Blender file when the server has no Blender to convert it. */
  canView: boolean,
  /** A thumbnail is already there, so a browser needn't draw one. */
  hasThumb: boolean,
});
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
  recent: array(libraryRecent),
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
  waitingForIdle: optional(boolean),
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
