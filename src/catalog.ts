import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { now, summarizeItemColumns, type AlbumRow, type ItemRow, type LibraryRow, type LibraryType, type ModelRow, type PhotoRow, type SeriesRow } from './db.ts';
import type { WatchState } from './contracts/index.ts';
import { BITMAP_SUB_CODECS, TEXT_SUB_CODECS, type ProbeStream } from './ffmpeg.ts';

export interface ExternalSubtitle {
  path: string;
  lang: string | null;
  forced: boolean;
  format: string;
}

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

export interface MediaInfo {
  container: string | null;
  duration: number | null;
  size: number;
  bitrate: number | null;
  video: {
    index: number;
    codec: string | null;
    codecTag: string | null;
    profile: string | null;
    level: number | null;
    width: number | null;
    height: number | null;
    pixFmt: string | null;
    hdr: boolean;
  } | null;
  audio: AudioTrack[];
  subtitles: SubtitleTrack[];
}

export interface LibraryInfo {
  id: number;
  name: string;
  type: LibraryType;
  lastScanAt: number | null;
  paths: string[];
  /** Photos and 3D model libraries: searches every drive of this computer instead of `paths`. */
  wholeComputer: boolean;
  /** Present and true when it's left out of the side bar, Home, Search and Watchlist on every device. */
  hidden?: boolean;
}

export interface LibraryListItem extends LibraryInfo {
  count: number;
}

export interface ItemSummary {
  id: number;
  kind: 'movie' | 'episode';
  libraryId: number;
  title: string;
  /** The title as named in the library, when `title` is its English translation. */
  originalTitle: string | null;
  year: number | null;
  seriesId: number | null;
  seriesTitle: string | null;
  season: number | null;
  episode: number | null;
  duration: number | null;
  height: number | null;
  languages: string[];
  hdr: boolean;
  hasSubs: boolean;
  size: number;
  addedAt: number;
  image: string;
  position: number;
  watched: boolean;
  lastWatchedAt: number | null;
}

export interface SeriesSummary {
  id: number;
  libraryId: number;
  title: string;
  originalTitle: string | null;
  year: number | null;
  episodes: number;
  seasons: number;
  watched: number;
  addedAt: number;
  lastWatchedAt: number | null;
  image: string;
}

export interface AlbumSummary {
  id: number;
  libraryId: number;
  name: string;
  /** Folder names between the library folder and this album. */
  crumbs: string[];
  count: number;
  /** Thumbnail of its newest photo, or of its main 3D model. */
  cover: string | null;
  firstShotAt: number | null;
  lastShotAt: number | null;
  /** 3D models only: how many bytes its model files take up together. */
  size?: number;
  /** 3D models only: distinct file formats present in this folder (sorted). */
  formats?: string[];
  /** 3D models only: ID and file name of the model chosen as cover. */
  coverModelId?: number | null;
  coverName?: string | null;
  /** 3D models only: true when the cover model was chosen manually. */
  coverOverride?: boolean;
  /** 3D models only: number of tiny helper files (< 100 KB) in this folder. */
  helperCount?: number;
  /** 3D models only: size in bytes of the largest file in this folder. */
  maxSize?: number;
  /** 3D models only: custom tags attached to this folder. */
  tags?: string[];
  /** 3D models only: true when pinned/starred. */
  pinned?: boolean;
  /** 3D models only: true when muted/hidden from the default library view. */
  hidden?: boolean;
}

export interface PhotoSummary {
  id: number;
  albumId: number;
  name: string;
  /** As shown, after rotation. Null when the file's headers didn't say. */
  width: number | null;
  height: number | null;
  takenAt: number | null;
  /** `takenAt`, or else when the file last changed: what photos are sorted and grouped by. */
  shotAt: number;
  size: number;
  format: string;
  thumb: string;
  full: string;
}

export interface ModelSummary {
  id: number;
  albumId: number;
  name: string;
  /** The file extension, lower case. */
  format: string;
  size: number;
  /** When the file last changed, in seconds. */
  changedAt: number;
  thumb: string;
  /** What the viewer loads: the file itself, or for a Blender file the glTF Blender makes of it. */
  view: string;
}

/** Which photos the viewer steps through: one album, or all of a library newest first. */
export type PhotoScope = { albumId: number } | { libraryId: number };

export interface ScannedPhotoInput {
  libraryId: number;
  albumId: number;
  path: string;
  size: number;
  mtime: number;
  format: string;
  width: number | null;
  height: number | null;
  orientation: number;
  takenAt: number | null;
  camera: string | null;
  preview: { offset: number; length: number } | null;
}

export interface ScannedModelInput {
  libraryId: number;
  albumId: number;
  path: string;
  size: number;
  mtime: number;
  format: string;
}

export interface ImageSource {
  id: number;
  path: string;
  mtime: number;
  duration: number | null;
  poster_path: string | null;
}

export interface ScannedItemInput {
  libraryId: number;
  seriesId: number | null;
  kind: 'movie' | 'episode';
  path: string;
  size: number;
  mtime: number;
  title: string;
  sortTitle: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  duration: number | null;
  container: string;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  bitrate: number | null;
  probeStreams: ProbeStream[];
  formatName: string | undefined;
  externalSubs: ExternalSubtitle[];
  posterPath: string | null;
}

export interface SidecarRefreshInput {
  seriesId: number | null;
  title: string;
  sortTitle: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  externalSubs: ExternalSubtitle[];
  posterPath: string | null;
}

export type RootScanState = 'online' | 'offline' | 'partial' | 'confirmationRequired';

export interface RootScanRecord {
  libraryId: number;
  root: string;
  state: RootScanState;
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  added: number;
  updated: number;
  removed: number;
  retained: number;
  reason: string | null;
}

export type LibraryFileEntry = Pick<ItemRow, 'id' | 'size' | 'mtime'>
  & Partial<Pick<ItemRow, 'external_subs' | 'poster_path' | 'title' | 'year' | 'season' | 'episode' | 'series_id'>>;

/** What the scanner needs from the catalog. Tests can hand the scanner a fake. */
export interface CatalogStore {
  getLibrary(id: number): LibraryInfo | null;
  listLibraryIds(): number[];
  listLibraryFiles(libraryId: number): Map<string, LibraryFileEntry>;
  ensureSeries(libraryId: number, title: string, sortKey: string, year: number | null, folder: string | null, poster: string | null): number;
  upsertScannedItem(input: ScannedItemInput, existingId?: number): void;
  refreshItemSidecars(id: number, input: SidecarRefreshInput): void;
  finalizeLibraryScan(libraryId: number, removeIds: number[]): void;
  transaction?<T>(fn: () => T): T;
  saveRootScans?(libraryId: number, roots: RootScanRecord[]): void;
  listRootScans?(libraryId?: number): RootScanRecord[];
  rootMounts?(libraryId: number): Map<string, string>;
  rememberRootMount?(libraryId: number, root: string, mount: string): void;
  relocateScannedItem?(id: number, file: string): void;
  listPhotoFiles?(libraryId: number): Map<string, Pick<PhotoRow, 'id' | 'size' | 'mtime'>>;
  ensureAlbum?(libraryId: number, root: string, folder: string): number;
  upsertPhoto?(input: ScannedPhotoInput, existingId?: number): void;
  finalizePhotoScan?(libraryId: number, removeIds: number[]): void;
  listModelFiles?(libraryId: number): Map<string, Pick<ModelRow, 'id' | 'size' | 'mtime'>>;
  upsertModel?(input: ScannedModelInput, existingId?: number): void;
  finalizeModelScan?(libraryId: number, removeIds: number[]): void;
}

type ProgressCols = {
  p_position: number | null; p_watched: number | null; p_updated: number | null; series_title?: string;
  /** English versions from the translations table, when there are any. */
  title_en?: string | null; series_title_en?: string | null;
};
type SummaryRow = Pick<ItemRow, 'id' | 'kind' | 'library_id' | 'series_id' | 'title' | 'year' | 'season' | 'episode' | 'duration' | 'height' | 'size' | 'added_at' | 'audio_languages' | 'hdr' | 'has_subs'> & ProgressCols;
type ItemWithProgress = ItemRow & ProgressCols;
type SeriesListRow = Pick<SeriesRow, 'id' | 'library_id' | 'title' | 'year'> & {
  title_en?: string | null;
  episodes: number;
  watched: number | null;
  last_added: number;
  seasons: number;
  last_watched: number | null;
};

/**
 * The rows of `table` the current request may see: rows in a folder locked with a PIN (src/lock.ts) are left out
 * until this device unlocks it. When nothing is locked for this request, queries target the bare table directly
 * so SQLite can use covering indexes.
 */
const filteredTable = (table: LockableTable) =>
  `(SELECT * FROM ${table} WHERE NOT locked(${PATH_COLUMN[table]}) AND NOT locked_library(library_id))`;

/** Tables whose rows can be in a locked folder, and the column that says where they are. */
const PATH_COLUMN = { items: 'path', series: 'folder', albums: 'path', photos: 'path', models: 'path' } as const;
type LockableTable = keyof typeof PATH_COLUMN;

/**
 * How SQL compares a stored path with a locked folder. `odd` is true unless `folderKey` in src/lock.ts would return
 * exactly `key` for that path: with `..`, a doubled separator, or (where case is ignored) a letter outside ASCII, only
 * JavaScript gives the right answer. Both use nothing but SQLite's own functions, so SQLite can index them and keeps
 * the indexes right whoever writes the row, an older Rubicon included. `after` is the character that sorts next after
 * the separator. When `odd` or `key` changes, the indexes below need new names.
 */
export function pathRule(platform: NodeJS.Platform) {
  const windows = platform === 'win32';
  const ignoresCase = windows || platform === 'darwin';
  const sep = windows ? '\\' : '/';
  return {
    name: windows ? 'windows' : ignoresCase ? 'macos' : 'posix',
    ignoresCase, sep, after: windows ? ']' : '0',
    key: (c: string) => (ignoresCase ? `lower(${c})` : c),
    odd: (c: string) => `(${[
      ...windows
        ? [`lower(substr(${c}, 1, 1)) NOT BETWEEN 'a' AND 'z'`, `substr(${c}, 2, 2) <> ':\\'`, `instr(substr(${c}, 3), ':')`, `instr(${c}, '/')`]
        : [`substr(${c}, 1, 1) <> '/'`],
      ...[sep, `.${sep}`, `..${sep}`].map((part) => `instr(${c} || '${sep}', '${sep}${part}')`),
      ...ignoresCase ? [`length(${c}) <> length(CAST(${c} AS BLOB))`] : [],
    ].join(' OR ')})`,
  };
}

/**
 * The same rows as `filteredTable`, for lists: the hidden rows are looked up once by index and left out by id, so
 * visible ones aren't asked about one by one. Odd paths still are. `libs` finds the library ids the rows really have.
 * (`>=` and `<=` rather than `=`, for which the planner reads the whole library when the key is an expression.)
 */
function listedTable(table: LockableTable, platform: NodeJS.Platform, paths: boolean, libraries: boolean) {
  const { key, odd, sep, after } = pathRule(platform);
  const column = `h.${PATH_COLUMN[table]}`;
  const under = `json_each(lock_hidden_paths()) k CROSS JOIN libs CROSS JOIN ${table} h ON h.library_id = libs.id`;
  return `(SELECT * FROM ${table} WHERE ${[
    ...paths ? [`id NOT IN (
      WITH RECURSIVE libs(id) AS (
        SELECT MIN(library_id) FROM ${table}
        UNION ALL SELECT (SELECT MIN(library_id) FROM ${table} WHERE library_id > libs.id) FROM libs WHERE libs.id IS NOT NULL
      )
      SELECT h.id FROM ${under} AND ${key(column)} >= k.value AND ${key(column)} <= k.value WHERE NOT ${odd(column)}
      UNION ALL SELECT h.id FROM ${under} AND ${key(column)} > k.value || '${sep}' AND ${key(column)} < k.value || '${after}' WHERE NOT ${odd(column)}
      UNION ALL SELECT h.id FROM ${table} h WHERE ${odd(column)} AND locked(${column}))`] : [],
    ...libraries ? ['library_id NOT IN (SELECT value FROM json_each(lock_hidden_libraries()))'] : [],
  ].join(' AND ')})`;
}

/** Leaves out libraries hidden to tidy up, on the pages that mix libraries. Their own pages still open. */
const NOT_HIDDEN = 'NOT IN (SELECT library_id FROM hidden_libraries)';

const PROGRESS_JOIN = `
  LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
  LEFT JOIN series s ON s.id = i.series_id
  LEFT JOIN translations ti ON ti.source = i.title
  LEFT JOIN translations ts ON ts.source = s.title`;

/** Episode order everywhere: by season, then episode, unnumbered ones last, then by file name. */
const EPISODE_ORDER = 'ORDER BY i.season IS NULL, i.season, i.episode IS NULL, i.episode, i.sort_title, i.id';
const ITEM_LAST_WATCHED = 'CASE WHEN p.watched = 1 OR p.position > 0 THEN p.updated_at END';
const WATCHED_COUNT = 'SUM(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END)';

/**
 * Tables for English titles and view choices. They live here rather than in db.ts because a headless server
 * loads this module on demand: after an update, a server started on the old code still has the old db.ts
 * (and its schema) in memory, and would otherwise pair it with this catalog until it restarts.
 */
export function ensureCatalogTables(db: DatabaseSync, platform: NodeJS.Platform = process.platform) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS translations (
      source TEXT PRIMARY KEY,   -- the title as named in the library
      english TEXT NOT NULL,
      sort_key TEXT NOT NULL,
      translated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prefs (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL        -- JSON
    );
    CREATE TABLE IF NOT EXISTS root_scans (
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      root TEXT NOT NULL,
      state TEXT NOT NULL,
      last_attempt_at INTEGER NOT NULL,
      last_success_at INTEGER,
      added INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      retained INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      PRIMARY KEY (library_id, root)
    );
    CREATE TABLE IF NOT EXISTS root_mounts (
      library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
      root TEXT NOT NULL,
      mount TEXT NOT NULL,
      PRIMARY KEY (library_id, root)
    );
    CREATE TABLE IF NOT EXISTS hidden_libraries (
      library_id INTEGER PRIMARY KEY REFERENCES libraries(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS model_thumb_failures (
      model_id INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
      mtime INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS album_cover_overrides (
      album_id INTEGER PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE,
      model_id INTEGER NOT NULL REFERENCES models(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS album_pins (
      album_id INTEGER PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE,
      pinned_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS album_tags (
      album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (album_id, tag)
    );
    CREATE TABLE IF NOT EXISTS hidden_albums (
      album_id INTEGER PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS progress_item ON progress(item_id);
    CREATE INDEX IF NOT EXISTS items_library_sort ON items(library_id, series_id, sort_title, id);
    -- These hold all that show counts and search look at, so items themselves aren't read. Each starts with the
    -- columns of the older index dropped after it, and does its work too.
    CREATE INDEX IF NOT EXISTS items_series_stats ON items(series_id, season, episode, added_at);
    DROP INDEX IF EXISTS items_series;
    CREATE INDEX IF NOT EXISTS items_search ON items(kind, sort_title, id, title, series_id, season, episode, library_id);
    DROP INDEX IF EXISTS items_kind_sort;
    CREATE INDEX IF NOT EXISTS items_series_added ON items(library_id, added_at DESC, series_id);
    CREATE INDEX IF NOT EXISTS models_album_cover ON models(album_id, size DESC, changed_at DESC, sort_name DESC, id DESC, format);
    DROP INDEX IF EXISTS models_album_size; -- models_album_cover without the format
    CREATE INDEX IF NOT EXISTS models_library_name ON models(library_id, sort_name, id);
    CREATE INDEX IF NOT EXISTS models_library_size ON models(library_id, size DESC, sort_name DESC, id DESC);`);
  // For `listedTable`. Without one of these the answers stay the same, only slower.
  const { name, ignoresCase, key, odd } = pathRule(platform);
  for (const [table, column] of Object.entries(PATH_COLUMN)) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${table}_odd_path_${name} ON ${table}(${column}) WHERE ${odd(column)}`);
    // Everywhere else the unique index on (library_id, path) already does it.
    if (ignoresCase) db.exec(`CREATE INDEX IF NOT EXISTS ${table}_lower_path ON ${table}(library_id, ${key(column)})`);
    else if (table === 'series') db.exec('CREATE INDEX IF NOT EXISTS series_folder ON series(library_id, folder)');
  }
  const progressCols = db.prepare('PRAGMA table_info(progress)').all() as { name: string }[];
  if (!progressCols.some((c) => c.name === 'change_seq')) {
    db.exec('ALTER TABLE progress ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS progress_seq ON progress(user_id, change_seq)');
  }
  const itemCols = new Set((db.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map((c) => c.name));
  let backfillSummary = false;
  if (!itemCols.has('audio_languages')) {
    db.exec("ALTER TABLE items ADD COLUMN audio_languages TEXT NOT NULL DEFAULT '[]'");
    backfillSummary = true;
  }
  if (!itemCols.has('hdr')) {
    db.exec('ALTER TABLE items ADD COLUMN hdr INTEGER NOT NULL DEFAULT 0');
    backfillSummary = true;
  }
  if (!itemCols.has('has_subs')) {
    db.exec('ALTER TABLE items ADD COLUMN has_subs INTEGER NOT NULL DEFAULT 0');
    backfillSummary = true;
  }
  if (backfillSummary) {
    const rows = db.prepare('SELECT id, probe_json, external_subs FROM items').all() as {
      id: number; probe_json: string | null; external_subs: string;
    }[];
    const upd = db.prepare('UPDATE items SET audio_languages = ?, hdr = ?, has_subs = ? WHERE id = ?');
    for (const r of rows) {
      const s = summarizeItemColumns(r.probe_json, r.external_subs);
      upd.run(s.audio_languages, s.hdr, s.has_subs, r.id);
    }
  }
}

const IMAGE_COLS = 'id, path, mtime, duration, poster_path';

type SortSpec = { cols: string[]; dir: 'ASC' | 'DESC' };

const MOVIE_SORTS: Record<string, SortSpec> = {
  title: { cols: ['i.sort_title'], dir: 'ASC' },
  added: { cols: ['i.added_at', 'i.id'], dir: 'DESC' },
  year: { cols: ['i.year'], dir: 'DESC' },
  watched: { cols: [ITEM_LAST_WATCHED], dir: 'DESC' },
  duration: { cols: ['i.duration'], dir: 'DESC' },
  resolution: { cols: ['i.height'], dir: 'DESC' },
  size: { cols: ['i.size'], dir: 'DESC' },
  random: { cols: ['random()'], dir: 'ASC' },
};

const SERIES_SORTS: Record<string, SortSpec> = {
  title: { cols: ['s.sort_title'], dir: 'ASC' },
  added: { cols: ['last_added'], dir: 'DESC' },
  year: { cols: ['s.year'], dir: 'DESC' },
  watched: { cols: ['last_watched'], dir: 'DESC' },
  episodes: { cols: ['episodes'], dir: 'DESC' },
  unwatched: { cols: ['unwatched_count'], dir: 'DESC' },
  random: { cols: ['random()'], dir: 'ASC' },
};

/** With English titles on, title order follows the English title where there is one. */
const MOVIE_SORTS_EN: Record<string, SortSpec> = { ...MOVIE_SORTS, title: { cols: ['COALESCE(ti.sort_key, i.sort_title)'], dir: 'ASC' } };
const SERIES_SORTS_EN: Record<string, SortSpec> = { ...SERIES_SORTS, title: { cols: ['COALESCE(ts.sort_key, s.sort_title)'], dir: 'ASC' } };

function orderBy(sorts: Record<string, SortSpec>, key: string | null, order: string | null, tiebreak: string) {
  const { cols, dir: natural } = key && Object.hasOwn(sorts, key) ? sorts[key] : sorts.title;
  const dir = order === 'asc' ? 'ASC' : order === 'desc' ? 'DESC' : natural;
  return `ORDER BY (${cols[0]}) IS NULL, ${cols.map((c) => `${c} ${dir}`).join(', ')}, ${tiebreak}`;
}

export function primaryVideoStream(streams: ProbeStream[]): ProbeStream | undefined {
  return streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
}

export function parseExternalSubs(raw: string | null | undefined): ExternalSubtitle[] {
  if (!raw) return [];
  return JSON.parse(raw) as ExternalSubtitle[];
}

export function parseLibraryPaths(raw: string): string[] {
  return JSON.parse(raw) as string[];
}

const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']);

export function isHdrTransfer(transfer: string | null | undefined): boolean {
  return !!transfer && HDR_TRANSFERS.has(transfer.toLowerCase());
}

export function mediaInfo(item: Pick<ItemRow, 'container' | 'duration' | 'size' | 'bitrate' | 'probe_json' | 'external_subs'>): MediaInfo {
  const probe = item.probe_json ? (JSON.parse(item.probe_json) as { streams: ProbeStream[] }) : { streams: [] };
  const video = primaryVideoStream(probe.streams);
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
  const ext = parseExternalSubs(item.external_subs);
  ext.forEach((x, i) =>
    subtitles.push({ key: `x${i}`, kind: 'text', codec: x.format, language: x.lang, title: null, forced: x.forced, default: false, external: true }),
  );
  return {
    container: item.container,
    duration: item.duration,
    size: item.size,
    bitrate: item.bitrate,
    video: video
      ? {
          index: video.index,
          codec: video.codec_name ?? null,
          codecTag: video.codec_tag_string ?? null,
          profile: video.profile ?? null,
          level: video.level ?? null,
          width: video.width ?? null,
          height: video.height ?? null,
          pixFmt: video.pix_fmt ?? null,
          hdr: isHdrTransfer(video.color_transfer),
        }
      : null,
    audio,
    subtitles,
  };
}

/** First episode after the last one watched, or the first unwatched one. */
export function nextEpisode<T extends { watched: boolean; position: number }>(eps: T[]): T | null {
  const inProgress = eps.find((e) => !e.watched && e.position > 0);
  if (inProgress) return inProgress;
  let last = -1;
  eps.forEach((e, i) => {
    if (e.watched) last = i;
  });
  return eps.slice(last + 1).find((e) => !e.watched) ?? null;
}

function libraryOut(l: LibraryRow): LibraryInfo {
  return {
    id: l.id, name: l.name, type: l.type, lastScanAt: l.last_scan_at, paths: parseLibraryPaths(l.paths),
    wholeComputer: !!l.whole_computer,
  };
}

type PhotoListRow = Pick<PhotoRow, 'id' | 'album_id' | 'name' | 'width' | 'height' | 'taken_at' | 'shot_at' | 'size' | 'format' | 'mtime'>;
const PHOTO_COLS = 'p.id, p.album_id, p.name, p.width, p.height, p.taken_at, p.shot_at, p.size, p.format, p.mtime';
/** Albums read oldest first, like a camera roll; All Photos newest first. */
const ALBUM_ORDER = 'ORDER BY p.shot_at, p.sort_name, p.id';
const ALL_ORDER = 'ORDER BY p.shot_at DESC, p.sort_name DESC, p.id DESC';

function photoSummary(r: PhotoListRow): PhotoSummary {
  // The file's change time is in the image URLs, so a browser never shows an old copy of an edited picture.
  const v = `v=${r.mtime}`;
  return {
    id: r.id, albumId: r.album_id, name: r.name, width: r.width, height: r.height, takenAt: r.taken_at, shotAt: r.shot_at,
    size: r.size, format: r.format, thumb: `/api/photos/${r.id}/thumb?${v}`, full: `/api/photos/${r.id}/full?${v}`,
  };
}

/** Files smaller than this are counted as tiny helper meshes (e.g. colliders, planes) for optional hiding. */
export const HELPER_MODEL_MAX_BYTES = 100 * 1024;

type AlbumListRow = AlbumRow & {
  n: number;
  first: number | null;
  last: number | null;
  cover: number | null;
  cover_mtime: number | null;
  cover_name?: string | null;
  cover_override?: number;
  bytes?: number | null;
  helper_count?: number | null;
  max_size?: number | null;
  formats?: string | null;
  tags?: string | null;
  pinned?: number;
  hidden?: number;
};

function albumSummary(a: AlbumListRow, kind: Gallery = 'photos'): AlbumSummary {
  // `relative` is slow, and a list can have thousands of folders.
  const rel = a.path.startsWith(a.root + path.sep) ? a.path.slice(a.root.length + 1) : path.relative(a.root, a.path);
  const crumbs = rel && !rel.startsWith('..') ? rel.split(path.sep).slice(0, -1) : [];
  if (kind !== 'models') {
    return {
      id: a.id, libraryId: a.library_id, name: a.name, crumbs, count: a.n,
      cover: a.cover === null ? null : `/api/${kind}/${a.cover}/thumb?v=${a.cover_mtime}`,
      firstShotAt: a.first, lastShotAt: a.last,
    };
  }
  const formats = a.formats ? a.formats.split(',').filter(Boolean).sort() : [];
  const tags = a.tags ? a.tags.split('\n').filter(Boolean).sort() : [];
  return {
    id: a.id, libraryId: a.library_id, name: a.name, crumbs, count: a.n,
    cover: a.cover === null ? null : `/api/models/${a.cover}/thumb?v=${a.cover_mtime}`,
    firstShotAt: a.first, lastShotAt: a.last,
    size: a.bytes ?? 0,
    formats,
    coverModelId: a.cover,
    coverName: a.cover_name ?? null,
    ...(a.cover_override ? { coverOverride: true } : {}),
    helperCount: a.helper_count ?? 0,
    maxSize: a.max_size ?? 0,
    tags,
    ...(a.pinned ? { pinned: true } : {}),
    ...(a.hidden ? { hidden: true } : {}),
  };
}

/** Libraries whose folders are albums: photos, and 3D models. */
export type Gallery = 'photos' | 'models';
/** Each one's table, and the date its albums are dated and sorted by. */
const GALLERY: Record<Gallery, { table: string; date: string }> = {
  photos: { table: 'photos', date: 'shot_at' },
  models: { table: 'models', date: 'changed_at' },
};

type ModelListRow = Pick<ModelRow, 'id' | 'album_id' | 'name' | 'format' | 'size' | 'mtime' | 'changed_at'>;
const MODEL_COLS = 'm.id, m.album_id, m.name, m.format, m.size, m.mtime, m.changed_at';
const MODEL_DRAWABLE = `m.size <= CASE m.format WHEN 'glb' THEN ${300 * 1024 * 1024} ELSE ${50 * 1024 * 1024} END`;
/**
 * Picks the main model for a folder or library cover: a manual per-album override first, then the largest file
 * browsers can draw as a thumbnail (GLB up to 300 MB via light copies; other formats and Blender quick-converts
 * up to 50 MB), falling back to the largest file overall when every model in the folder is bigger than that, and
 * pushing models that permanently failed to render (for their current mtime) to the back.
 * Expects LEFT JOINs `album_cover_overrides o` and `model_thumb_failures f` on `m`.
 */
const MODEL_COVER_ORDER_JOINED = `CASE
  WHEN o.model_id IS NOT NULL THEN -1
  WHEN f.model_id IS NOT NULL THEN 2
  WHEN ${MODEL_DRAWABLE} THEN 0
  ELSE 1
END ASC, m.size DESC, m.changed_at DESC, m.sort_name DESC, m.id DESC`;

const MODEL_NOT_FAILED = 'NOT EXISTS (SELECT 1 FROM model_thumb_failures f WHERE f.model_id = m.id AND f.mtime = m.mtime)';
const MODEL_NOT_MUTED = 'm.album_id NOT IN (SELECT album_id FROM hidden_albums)';

/**
 * The ranking above for whole lists: the id of the largest model that passes the first of `tests` any model passes.
 * Each test walks an index from the largest model down, so nothing is ranked or sorted. The planner picks the size
 * index because of the test on `size`; INDEXED BY can't be used on a filtered table.
 */
const modelCover = (table: string, where: string, tests: string[]) => `COALESCE(${tests.map((test) => `(
  SELECT m.id FROM ${table} m WHERE ${where} AND m.size >= 0 AND ${test}
  ORDER BY m.size DESC, m.changed_at DESC, m.sort_name DESC, m.id DESC LIMIT 1)`).join(', ')})`;

/** What models can be sorted by. Every column runs the same way, so the viewer can find neighbours by comparing rows. */
const MODEL_SORTS = {
  name: { cols: ['sort_name', 'id'], dir: 'asc' },
  changed: { cols: ['changed_at', 'sort_name', 'id'], dir: 'desc' },
  size: { cols: ['size', 'sort_name', 'id'], dir: 'desc' },
} as const;
export type ModelSort = { sort?: string | null; order?: string | null };

/** The asked-for order, or the usual one: albums by file name, All Models newest change first. */
function modelOrder(scope: 'album' | 'all', { sort, order }: ModelSort = {}) {
  const key = sort && Object.hasOwn(MODEL_SORTS, sort) ? sort as keyof typeof MODEL_SORTS : scope === 'album' ? 'name' : 'changed';
  const { cols, dir } = MODEL_SORTS[key];
  return { cols, ascending: (order === 'asc' || order === 'desc' ? order : dir) === 'asc' };
}

function modelOrderBy(cols: readonly ('sort_name' | 'id' | 'changed_at' | 'size')[], ascending: boolean) {
  return `ORDER BY ${cols.map((c) => `${c} ${ascending ? 'ASC' : 'DESC'}`).join(', ')}`;
}

function modelSummary(r: ModelListRow): ModelSummary {
  const v = `v=${r.mtime}`;
  // Under files/ so that a model's relative paths to its textures and buffers resolve beside it.
  const own = `/api/models/${r.id}/files/${encodeURIComponent(r.name)}?${v}`;
  return {
    id: r.id, albumId: r.album_id, name: r.name, format: r.format, size: r.size, changedAt: r.changed_at,
    thumb: `/api/models/${r.id}/thumb?${v}`,
    view: r.format === 'blend' ? `/api/models/${r.id}/view.glb?${v}` : own,
  };
}

export function isGallery(type: LibraryType): type is Gallery {
  return type === 'photos' || type === 'models';
}

/** Name an album after its folder; a drive or library folder at the top keeps its whole path. */
function albumName(folder: string) {
  return path.basename(folder) || folder;
}

function itemSummary(r: SummaryRow, english = false): ItemSummary {
  const languages = r.audio_languages && r.audio_languages !== '[]' ? (JSON.parse(r.audio_languages) as string[]) : [];
  const title = (english && r.title_en) || r.title;
  return {
    id: r.id,
    kind: r.kind,
    libraryId: r.library_id,
    title,
    originalTitle: title !== r.title ? r.title : null,
    year: r.year,
    seriesId: r.series_id,
    seriesTitle: (english && r.series_title_en) || (r.series_title ?? null),
    season: r.season,
    episode: r.episode,
    duration: r.duration,
    height: r.height,
    languages,
    hdr: !!r.hdr,
    hasSubs: !!r.has_subs,
    size: r.size,
    addedAt: r.added_at,
    image: `/api/items/${r.id}/image`,
    position: r.p_position ?? 0,
    watched: !!r.p_watched,
    lastWatchedAt: r.p_watched || r.p_position ? r.p_updated : null,
  };
}

function seriesSummary(s: SeriesListRow, english = false): SeriesSummary {
  const title = (english && s.title_en) || s.title;
  return {
    id: s.id,
    libraryId: s.library_id,
    title,
    originalTitle: title !== s.title ? s.title : null,
    year: s.year,
    episodes: s.episodes,
    seasons: s.seasons,
    watched: s.watched ?? 0,
    addedAt: s.last_added,
    lastWatchedAt: s.last_watched,
    image: `/api/series/${s.id}/image`,
  };
}

function slimStream(s: ProbeStream) {
  return {
    index: s.index,
    codec_type: s.codec_type,
    codec_name: s.codec_name,
    codec_tag_string: s.codec_tag_string,
    profile: s.profile,
    level: s.level,
    width: s.width,
    height: s.height,
    pix_fmt: s.pix_fmt,
    color_transfer: s.color_transfer,
    color_primaries: s.color_primaries,
    color_space: s.color_space,
    channels: s.channels,
    channel_layout: s.channel_layout,
    disposition: s.disposition ? { default: s.disposition.default, forced: s.disposition.forced, attached_pic: s.disposition.attached_pic } : undefined,
    tags: s.tags ? { language: s.tags.language, title: s.tags.title } : undefined,
  };
}

/** Decides, for the request being answered, which files it may see. */
export interface RowFilter {
  /** False when nothing is locked or there's no request: rows aren't checked one by one. */
  active(): boolean;
  /** Whether a file or folder path is in a folder this request hasn't unlocked. */
  hidden(path: string): boolean;
  /** Whether an entire library (e.g. a whole-computer library) is locked and hasn't been unlocked. */
  hiddenLibrary?(libraryId: number): boolean;
  /**
   * Everything hidden from this request: folders as `folderKey` writes them on `platform`, and libraries. Null when
   * SQL can't compare one of them exactly, so rows are checked one by one.
   */
  hiddenKeys?(platform: NodeJS.Platform): { paths: string[]; libraries: number[] } | null;
}

export class Catalog implements CatalogStore {
  private db: DatabaseSync;
  private platform: NodeJS.Platform;
  private txDepth = 0;
  private stmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  /** Show English titles from the translations table in place of the originals (config translateTitles). */
  englishTitles = false;
  /** Called after watch state changes, whichever device changed it. */
  onWatchChange: (changes: WatchState[], cursor: number) => void = () => {};

  /** Which rows the current request may see (src/lock.ts). Without one, every row is visible. */
  rowFilter: RowFilter | null = null;

  constructor(db: DatabaseSync, platform: NodeJS.Platform = process.platform) {
    this.db = db;
    this.platform = platform;
    ensureCatalogTables(db, platform);
    // Used by filtered queries when locks are active. None is deterministic: the answer depends on the request asking.
    db.function('lock_active', { deterministic: false }, () => (this.rowFilter?.active() ? 1 : 0));
    db.function('locked', { deterministic: false }, (p) => (this.rowFilter?.hidden(String(p ?? '')) ? 1 : 0));
    const hiddenKeys = (part: 'paths' | 'libraries') => () => {
      const keys = this.rowFilter?.hiddenKeys?.(this.platform);
      if (!keys) throw new Error('Locked folders can’t be looked up by key.'); // Never an empty list: that shows everything.
      return JSON.stringify(keys[part]);
    };
    db.function('lock_hidden_paths', { deterministic: false }, hiddenKeys('paths'));
    db.function('lock_hidden_libraries', { deterministic: false }, hiddenKeys('libraries'));
    db.function('locked_library', { deterministic: false }, (id) => (this.rowFilter?.hiddenLibrary?.(Number(id)) ? 1 : 0));
  }

  /** Reuse compiled SQLite statements across hot read/write queries (bounded LRU). */
  private stmt(sql: string) {
    let s = this.stmtCache.get(sql);
    if (s) {
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, s);
      return s;
    }
    s = this.db.prepare(sql);
    if (this.stmtCache.size >= 128) {
      const oldest = this.stmtCache.keys().next().value;
      if (oldest !== undefined) this.stmtCache.delete(oldest);
    }
    this.stmtCache.set(sql, s);
    return s;
  }

  /** Run `fn` inside a write transaction (`BEGIN IMMEDIATE`), using savepoints when nested. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `rubicon_sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this.txDepth++;
      try {
        const out = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return out;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } catch {}
        throw err;
      } finally {
        this.txDepth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  /** Whether the current request is kept from seeing some rows, so an empty answer may be a locked one. */
  private hidesAnything() {
    return !!this.rowFilter?.active();
  }

  /** `table` without the rows hidden from this request, for lists. A request with nothing hidden reads the bare table. */
  private listed(table: LockableTable) {
    if (!this.hidesAnything()) return table;
    const keys = this.rowFilter!.hiddenKeys?.(this.platform);
    if (!keys) return filteredTable(table);
    if (!keys.paths.length && !keys.libraries.length) return table;
    return listedTable(table, this.platform, keys.paths.length > 0, keys.libraries.length > 0);
  }

  /** The same rows, for the few in one album or series, or found by id: asking about those beats finding every hidden row. */
  private checked(table: LockableTable) {
    return this.hidesAnything() ? filteredTable(table) : table;
  }

  private itemsTable() { return this.listed('items'); }
  private seriesTable() { return this.listed('series'); }
  private albumsTable() { return this.listed('albums'); }
  private photosTable() { return this.listed('photos'); }
  private modelsTable() { return this.listed('models'); }

  private galleryRows(kind: Gallery) {
    return kind === 'photos' ? this.photosTable() : this.modelsTable();
  }

  private itemSelect(table: string) {
    return `
      SELECT i.*, p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title,
             ti.english AS title_en, ts.english AS series_title_en
      FROM ${table} i ${PROGRESS_JOIN}`;
  }

  private summarySelect(table = this.itemsTable()) {
    return `
      SELECT i.id, i.kind, i.library_id, i.series_id, i.title, i.year, i.season, i.episode, i.duration, i.height, i.size, i.added_at,
             i.audio_languages, i.hdr, i.has_subs,
             p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title,
             ti.english AS title_en, ts.english AS series_title_en
      FROM ${table} i ${PROGRESS_JOIN}`;
  }

  private seriesSelect(series = this.seriesTable(), items = this.itemsTable()) {
    return `
      SELECT s.id, s.library_id, s.title, s.year, COUNT(i.id) AS episodes, ${WATCHED_COUNT} AS watched,
             COUNT(i.id) - ${WATCHED_COUNT} AS unwatched_count,
             MAX(i.added_at) AS last_added, COUNT(DISTINCT i.season) AS seasons, MAX(${ITEM_LAST_WATCHED}) AS last_watched,
             ts.english AS title_en
      FROM ${series} s JOIN ${items} i ON i.series_id = s.id
      LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
      LEFT JOIN translations ts ON ts.source = s.title`;
  }

  /**
   * The 20 shows with the newest rows. `rows` selects `id` (the show) and `at`, newest first; `tie` orders shows with
   * equal times. A few hundred rows mostly settle it. When they don't, as after adding a very long show, it reads more.
   */
  private newestSeries(rows: string, args: number[], tie: 'ASC' | 'DESC'): number[] {
    const top = this.stmt(
      `SELECT id, MAX(at) AS at, MIN(MIN(at)) OVER () AS oldest, SUM(COUNT(*)) OVER () AS n
       FROM (${rows} LIMIT ?) GROUP BY id ORDER BY MAX(at) DESC, id ${tie} LIMIT 20`,
    );
    for (const limit of [200, 2000]) {
      const found = top.all(...args, limit) as { id: number; at: number; oldest: number; n: number }[];
      // Rows as old as the oldest one read may be left out, and could tie with the last show.
      if (!found.length || found[0].n < limit || (found.length === 20 && found[19].at > found[0].oldest)) return found.map((s) => s.id);
    }
    return (top.all(...args, -1) as { id: number }[]).map((s) => s.id);
  }

  /** A library as the current request may see it: without its locked folders, or null when every one is locked. */
  private visibleLibrary(l: LibraryRow): LibraryInfo | null {
    const out = libraryOut(l);
    if (!this.hidesAnything()) return out;
    if (this.rowFilter!.hiddenLibrary?.(l.id)) return null;
    const paths = out.paths.filter((p) => !this.rowFilter!.hidden(p));
    if (out.paths.length && !paths.length) return null;
    return { ...out, paths };
  }

  /** A library just changed, as the request that changed it may see it. */
  private shownLibrary(l: LibraryRow): LibraryInfo {
    return this.visibleLibrary(l) ?? { ...libraryOut(l), paths: [] };
  }

  /** A library's folders, locked ones included, for keeping them when someone who can't see them edits it. */
  libraryPaths(id: number): string[] {
    const row = this.getLibraryRow(id);
    return row ? parseLibraryPaths(row.paths) : [];
  }

  private item = (r: SummaryRow) => itemSummary(r, this.englishTitles);
  private series = (s: SeriesListRow) => seriesSummary(s, this.englishTitles);

  // ---- View choices ---------------------------------------------------------------------
  prefs(): Record<string, unknown> {
    const rows = this.db.prepare('SELECT key, value FROM prefs').all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  }

  /** `json` is the value already encoded as JSON. */
  setPref(key: string, json: string) {
    this.db.prepare('INSERT OR REPLACE INTO prefs (key, value) VALUES (?, ?)').run(key, json);
  }

  // ---- Libraries --------------------------------------------------------------------------
  listMounts(): { id: number; path: string }[] {
    return this.db.prepare('SELECT id, path FROM storage_mounts ORDER BY id').all() as { id: number; path: string }[];
  }

  addMount(folder: string, key: string): { id: number; path: string } {
    this.db.prepare('INSERT INTO storage_mounts(path, path_key) VALUES (?, ?) ON CONFLICT(path_key) DO NOTHING').run(folder, key);
    return this.db.prepare('SELECT id, path FROM storage_mounts WHERE path_key = ?').get(key) as { id: number; path: string };
  }

  removeMount(id: number) {
    this.db.prepare('DELETE FROM storage_mounts WHERE id = ?').run(id);
  }

  listLibraries(): LibraryListItem[] {
    const rows = this.db.prepare('SELECT * FROM libraries ORDER BY name COLLATE NOCASE').all() as unknown as LibraryRow[];
    const visibleLibs = rows.flatMap((l) => {
      const lib = this.visibleLibrary(l);
      return lib ? [lib] : [];
    });
    const types = new Set(visibleLibs.map((l) => l.type));
    const tally = (sql: string) => new Map((this.stmt(sql).all() as { id: number; n: number }[]).map((r) => [r.id, r.n]));
    const counts: Partial<Record<LibraryType, Map<number, number>>> = {};
    // The only library of its kind owns the whole table, and SQLite counts a whole table without going row by row.
    const whole = (type: Gallery) => {
      const of = rows.filter((l) => l.type === type);
      if (of.length !== 1 || this.hidesAnything()) return null;
      return tally(`SELECT ${of[0].id} AS id, COUNT(*) AS n FROM ${GALLERY[type].table}`);
    };
    if (types.has('movies')) counts.movies = tally(`SELECT library_id AS id, COUNT(*) AS n FROM ${this.itemsTable()} WHERE library_id IN (SELECT id FROM libraries WHERE type = 'movies') GROUP BY library_id`);
    if (types.has('shows')) counts.shows = tally(`SELECT s.library_id AS id, COUNT(*) AS n FROM ${this.seriesTable()} s WHERE EXISTS (SELECT 1 FROM ${this.itemsTable()} i WHERE i.series_id = s.id) GROUP BY s.library_id`);
    if (types.has('photos')) counts.photos = whole('photos') ?? tally(`SELECT library_id AS id, COUNT(*) AS n FROM ${this.photosTable()} GROUP BY library_id`);
    if (types.has('models')) counts.models = whole('models') ?? tally(`SELECT library_id AS id, COUNT(*) AS n FROM ${this.modelsTable()} GROUP BY library_id`);
    const hidden = this.hiddenLibraryIds();
    return visibleLibs.map((lib) => ({ ...lib, count: counts[lib.type]?.get(lib.id) ?? 0, ...(hidden.has(lib.id) ? { hidden: true } : {}) }));
  }

  private hiddenLibraryIds(): Set<number> {
    return new Set((this.db.prepare('SELECT library_id AS id FROM hidden_libraries').all() as { id: number }[]).map((r) => r.id));
  }

  /** Hide a library from the side bar, Home, Search and Watchlist on every device, or show it again. Not a lock. */
  setLibraryHidden(id: number, hidden: boolean) {
    this.db.prepare(hidden ? 'INSERT OR IGNORE INTO hidden_libraries (library_id) VALUES (?)' : 'DELETE FROM hidden_libraries WHERE library_id = ?').run(id);
  }

  listLibraryIds(): number[] {
    return (this.db.prepare('SELECT id FROM libraries').all() as { id: number }[]).map((r) => r.id);
  }

  getLibrary(id: number): LibraryInfo | null {
    const row = this.getLibraryRow(id);
    return row ? this.visibleLibrary(row) : null;
  }

  private getLibraryRow(id: number): LibraryRow | null {
    return (this.stmt('SELECT * FROM libraries WHERE id = ?').get(id) as LibraryRow | undefined) ?? null;
  }

  createLibrary(name: string, type: LibraryType, paths: string[], wholeComputer = false): LibraryInfo {
    const res = this.db
      .prepare('INSERT INTO libraries (name, type, paths, created_at, whole_computer) VALUES (?, ?, ?, ?, ?)')
      .run(name, type, JSON.stringify(paths), now(), isGallery(type) && wholeComputer ? 1 : 0);
    const id = Number(res.lastInsertRowid);
    return this.shownLibrary(this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow);
  }

  updateLibrary(id: number, name: string, paths: string[], wholeComputer = false): LibraryInfo | null {
    const lib = this.getLibraryRow(id);
    if (!lib) return null;
    this.db.prepare('UPDATE libraries SET name = ?, paths = ?, whole_computer = ? WHERE id = ?')
      .run(name, JSON.stringify(paths), isGallery(lib.type) && wholeComputer ? 1 : 0, id);
    return this.shownLibrary(this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow);
  }

  deleteLibrary(id: number) {
    this.db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
  }

  // ---- Browsing & Search ------------------------------------------------------------------
  browseLibrary(userId: number, libraryId: number, sort: string | null = null, order: string | null = null) {
    const lib = this.getLibraryRow(libraryId);
    const library = lib && this.visibleLibrary(lib);
    if (!lib || !library) return null;
    if (this.hiddenLibraryIds().has(lib.id)) library.hidden = true;
    if (lib.type === 'photos') return { library, allPhotos: this.allPhotosSummary(lib.id), albums: this.albums(lib.id) };
    if (lib.type === 'models') return { library, allModels: this.allModelsSummary(lib.id), albums: this.albums(lib.id, 'models') };
    if (lib.type === 'movies') {
      const items = this.db
        .prepare(`${this.summarySelect()} WHERE i.library_id = ? ${orderBy(this.englishTitles ? MOVIE_SORTS_EN : MOVIE_SORTS, sort, order, 'i.sort_title, i.id')}`)
        .all(userId, lib.id) as unknown as SummaryRow[];
      return { library, items: items.map(this.item) };
    }
    const series = this.db
      .prepare(`${this.seriesSelect()} WHERE s.library_id = ? GROUP BY s.id ${orderBy(this.englishTitles ? SERIES_SORTS_EN : SERIES_SORTS, sort, order, 's.sort_title')}`)
      .all(userId, lib.id) as unknown as SeriesListRow[];
    return { library, series: series.map(this.series) };
  }

  episodesOf(userId: number, seriesId: number): ItemSummary[] {
    const rows = this.db
      .prepare(`${this.summarySelect(this.checked('items'))} WHERE i.series_id = ? ${EPISODE_ORDER}`)
      .all(userId, seriesId) as unknown as SummaryRow[];
    return rows.map(this.item);
  }

  getSeriesDetail(userId: number, seriesId: number) {
    const s = this.db
      .prepare(`SELECT s.*, ts.english AS title_en FROM ${this.checked('series')} s LEFT JOIN translations ts ON ts.source = s.title WHERE s.id = ?`)
      .get(seriesId) as (SeriesRow & { title_en: string | null }) | undefined;
    if (!s) return null;
    const episodes = this.episodesOf(userId, seriesId);
    // A series whose every episode is in a locked folder is hidden too.
    if (!episodes.length && this.hidesAnything()) return null;
    const title = (this.englishTitles && s.title_en) || s.title;
    return {
      series: {
        id: s.id, libraryId: s.library_id, libraryName: this.getLibrary(s.library_id)?.name ?? null,
        title, originalTitle: title !== s.title ? s.title : null, year: s.year,
        image: `/api/series/${s.id}/image`,
      },
      episodes,
      nextUp: nextEpisode(episodes),
    };
  }

  getItemDetail(userId: number, itemId: number) {
    const row = this.db.prepare(`${this.itemSelect(this.checked('items'))} WHERE i.id = ?`).get(userId, itemId) as ItemWithProgress | undefined;
    if (!row) return null;
    const summarySql = this.summarySelect(this.checked('items'));
    let nextRow: SummaryRow | undefined;
    let prevRow: SummaryRow | undefined;
    if (row.series_id) {
      const tuple = '(i.season IS NULL, COALESCE(i.season, 0), i.episode IS NULL, COALESCE(i.episode, 0), i.sort_title, i.id)';
      const at = [
        row.season === null ? 1 : 0, row.season ?? 0,
        row.episode === null ? 1 : 0, row.episode ?? 0,
        row.sort_title, row.id,
      ];
      prevRow = this.db
        .prepare(`${summarySql} WHERE i.series_id = ? AND ${tuple} < (?, ?, ?, ?, ?, ?) ORDER BY i.season IS NULL DESC, i.season DESC, i.episode IS NULL DESC, i.episode DESC, i.sort_title DESC, i.id DESC LIMIT 1`)
        .get(userId, row.series_id, ...at) as SummaryRow | undefined;
      nextRow = this.db
        .prepare(`${summarySql} WHERE i.series_id = ? AND ${tuple} > (?, ?, ?, ?, ?, ?) ORDER BY i.season IS NULL ASC, i.season ASC, i.episode IS NULL ASC, i.episode ASC, i.sort_title ASC, i.id ASC LIMIT 1`)
        .get(userId, row.series_id, ...at) as SummaryRow | undefined;
    } else {
      prevRow = this.db
        .prepare(`${summarySql} WHERE i.library_id = ? AND i.series_id IS NULL AND (i.sort_title, i.id) < (?, ?) ORDER BY i.sort_title DESC, i.id DESC LIMIT 1`)
        .get(userId, row.library_id, row.sort_title, row.id) as SummaryRow | undefined;
      nextRow = this.db
        .prepare(`${summarySql} WHERE i.library_id = ? AND i.series_id IS NULL AND (i.sort_title, i.id) > (?, ?) ORDER BY i.sort_title ASC, i.id ASC LIMIT 1`)
        .get(userId, row.library_id, row.sort_title, row.id) as SummaryRow | undefined;
    }
    return {
      ...this.item(row),
      libraryName: this.getLibrary(row.library_id)?.name ?? null,
      fileName: path.basename(row.path),
      path: row.path,
      media: mediaInfo(row),
      next: nextRow ? this.item(nextRow) : null,
      previous: prevRow ? this.item(prevRow) : null,
    };
  }

  surprise(userId: number) {
    const row = this.db.prepare(`${this.summarySelect(this.checked('items'))} WHERE i.id = (SELECT id FROM ${this.itemsTable()} WHERE library_id ${NOT_HIDDEN} ORDER BY random() LIMIT 1)`)
      .get(userId) as SummaryRow | undefined;
    return row ? this.item(row) : null;
  }

  savedTitles(userId: number, keys: string[]) {
    if (!keys.length) return [];
    const itemIds: number[] = [];
    const seriesIds: number[] = [];
    const seenItems = new Set<number>();
    const seenSeries = new Set<number>();
    for (const key of keys) {
      const id = Number(key.slice(1));
      if (key.startsWith('s')) {
        if (!seenSeries.has(id)) { seenSeries.add(id); seriesIds.push(id); }
      } else if (!seenItems.has(id)) {
        seenItems.add(id);
        itemIds.push(id);
      }
    }
    const itemsById = new Map<number, ItemSummary>();
    if (itemIds.length) {
      const marks = itemIds.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`${this.summarySelect(this.checked('items'))} WHERE i.id IN (${marks}) AND i.library_id ${NOT_HIDDEN}`)
        .all(userId, ...itemIds) as unknown as SummaryRow[];
      for (const r of rows) itemsById.set(r.id, this.item(r));
    }
    const seriesById = new Map<number, SeriesSummary>();
    if (seriesIds.length) {
      const marks = seriesIds.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`${this.seriesSelect(this.checked('series'), this.checked('items'))} WHERE s.id IN (${marks}) AND s.library_id ${NOT_HIDDEN} GROUP BY s.id`)
        .all(userId, ...seriesIds) as unknown as SeriesListRow[];
      for (const r of rows) seriesById.set(r.id, this.series(r));
    }
    const titles: (SeriesSummary | ItemSummary)[] = [];
    for (const key of keys) {
      const id = Number(key.slice(1));
      const found = key.startsWith('s') ? seriesById.get(id) : itemsById.get(id);
      if (found) titles.push(found);
    }
    return titles;
  }

  getHome(userId: number) {
    const summarySql = this.summarySelect();
    const seriesSql = this.seriesSelect();
    const itemsTbl = this.itemsTable();
    const photosTbl = this.photosTable();
    const modelsTbl = this.modelsTable();

    const continueRows = this.db
      .prepare(`${summarySql} WHERE p.watched = 0 AND p.position > 0 AND i.library_id ${NOT_HIDDEN} ORDER BY p.updated_at DESC LIMIT 20`)
      .all(userId) as unknown as SummaryRow[];
    const continueIds = new Set(continueRows.map((r) => r.id));

    const recentSeries = this.newestSeries(
      `SELECT i.series_id AS id, p.updated_at AS at
       FROM progress p JOIN ${itemsTbl} i ON i.id = p.item_id
       WHERE p.user_id = ? AND (p.watched = 1 OR p.position > 0) AND i.series_id IS NOT NULL AND i.library_id ${NOT_HIDDEN}
       ORDER BY p.updated_at DESC`,
      [userId], 'DESC');

    const nextUp: ItemSummary[] = [];
    if (recentSeries.length) {
      const placeholders = recentSeries.map(() => '?').join(', ');
      const slimEpisodes = this.db
        .prepare(
          `SELECT i.id, i.series_id, COALESCE(p.watched, 0) AS watched, COALESCE(p.position, 0) AS position
           FROM ${itemsTbl} i
           LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
           WHERE i.series_id IN (${placeholders}) ${EPISODE_ORDER}`,
        )
        .all(userId, ...recentSeries) as {
          id: number; series_id: number; watched: number; position: number;
        }[];
      const bySeries = new Map<number, { id: number; watched: boolean; position: number }[]>();
      for (const row of slimEpisodes) {
        let list = bySeries.get(row.series_id);
        if (!list) {
          list = [];
          bySeries.set(row.series_id, list);
        }
        list.push({ id: row.id, watched: !!row.watched, position: row.position });
      }
      const selectedIds: number[] = [];
      for (const id of recentSeries) {
        const eps = bySeries.get(id) ?? [];
        const n = nextEpisode(eps);
        if (n && !continueIds.has(n.id) && eps.some((e) => e.watched)) selectedIds.push(n.id);
      }
      if (selectedIds.length) {
        const idMarks = selectedIds.map(() => '?').join(', ');
        const rows = this.db
          .prepare(`${summarySql} WHERE i.id IN (${idMarks})`)
          .all(userId, ...selectedIds) as unknown as SummaryRow[];
        const byId = new Map(rows.map((r) => [r.id, this.item(r)]));
        for (const id of selectedIds) {
          const summary = byId.get(id);
          if (summary) nextUp.push(summary);
        }
      }
    }

    const rows = this.db.prepare(`SELECT * FROM libraries WHERE id ${NOT_HIDDEN} ORDER BY name COLLATE NOCASE`).all() as unknown as LibraryRow[];
    const libs = rows.flatMap((l) => {
      const library = this.visibleLibrary(l);
      return library ? [{ ...l, library }] : [];
    });
    const recent = libs.map((l) => {
      if (l.type === 'photos') {
        const photos = this.db
          .prepare(`SELECT ${PHOTO_COLS} FROM ${photosTbl} p WHERE p.library_id = ? ORDER BY p.added_at DESC, p.shot_at DESC, p.id DESC LIMIT 20`)
          .all(l.id) as unknown as PhotoListRow[];
        return { library: l.library, photos: photos.map(photoSummary) };
      }
      if (l.type === 'models') {
        const models = this.db
          .prepare(`SELECT ${MODEL_COLS} FROM ${modelsTbl} m WHERE m.library_id = ? ORDER BY m.added_at DESC, m.changed_at DESC, m.id DESC LIMIT 20`)
          .all(l.id) as unknown as ModelListRow[];
        return { library: l.library, models: models.map(modelSummary) };
      }
      if (l.type === 'movies') {
        const items = this.stmt(`${summarySql} WHERE i.library_id = ? ORDER BY i.added_at DESC, i.id DESC LIMIT 20`)
          .all(userId, l.id) as unknown as SummaryRow[];
        return { library: l.library, items: items.map(this.item) };
      }
      if (!this.hidesAnything()) {
        const topSeries = this.newestSeries(
          `SELECT series_id AS id, added_at AS at FROM ${itemsTbl} WHERE library_id = ? AND series_id IS NOT NULL ORDER BY added_at DESC`,
          [l.id], 'ASC');
        if (!topSeries.length) return { library: l.library, series: [] };
        const marks = topSeries.map(() => '?').join(', ');
        const series = this.db
          .prepare(`${seriesSql} WHERE s.id IN (${marks}) GROUP BY s.id ORDER BY last_added DESC`)
          .all(userId, ...topSeries) as unknown as SeriesListRow[];
        return { library: l.library, series: series.map(this.series) };
      }
      const series = this.stmt(`${seriesSql} WHERE s.library_id = ? GROUP BY s.id ORDER BY last_added DESC LIMIT 20`)
        .all(userId, l.id) as unknown as SeriesListRow[];
      return { library: l.library, series: series.map(this.series) };
    });
    return { continueWatching: continueRows.map(this.item), nextUp, recent };
  }

  search(userId: number, query: string) {
    const q = query.trim();
    if (!q) return { movies: [], series: [], episodes: [] };
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    // English titles are searchable only while they're shown, so a match never looks unrelated.
    const args = this.englishTitles ? [like, like] : [like];
    const matches = (title: string) => this.englishTitles
      ? `(${title} LIKE ? ESCAPE '\\' OR ${title} IN (SELECT source FROM translations WHERE english LIKE ? ESCAPE '\\'))`
      : `${title} LIKE ? ESCAPE '\\'`;
    // Each inner query picks the few rows to show from an index alone. Only those are then read in full.
    const summarySql = this.summarySelect();
    const itemsTbl = this.itemsTable();
    const episodeOrder = 's.sort_title, i.season, i.episode, i.sort_title, i.id';
    const movies = this.db
      .prepare(`${summarySql} WHERE i.id IN (
        SELECT i.id FROM ${itemsTbl} i WHERE i.kind = 'movie' AND i.library_id ${NOT_HIDDEN} AND ${matches('i.title')}
        ORDER BY i.sort_title, i.id LIMIT 40) ORDER BY i.sort_title, i.id`)
      .all(userId, ...args) as unknown as SummaryRow[];
    const episodes = this.db
      .prepare(`${summarySql} WHERE i.id IN (
        SELECT i.id FROM ${itemsTbl} i LEFT JOIN series s ON s.id = i.series_id
        WHERE i.kind = 'episode' AND i.library_id ${NOT_HIDDEN} AND ${matches('i.title')}
        ORDER BY ${episodeOrder} LIMIT 40) ORDER BY ${episodeOrder}`)
      .all(userId, ...args) as unknown as SummaryRow[];
    const series = this.db
      .prepare(`${this.seriesSelect()} WHERE s.id IN (
        SELECT s.id FROM ${this.seriesTable()} s WHERE s.library_id ${NOT_HIDDEN} AND ${matches('s.title')}
          AND EXISTS (SELECT 1 FROM ${itemsTbl} i WHERE i.series_id = s.id)
        ORDER BY s.sort_title, s.id LIMIT 40) GROUP BY s.id ORDER BY s.sort_title, s.id`)
      .all(userId, ...args) as unknown as SeriesListRow[];
    return { movies: movies.map(this.item), series: series.map(this.series), episodes: episodes.map(this.item) };
  }

  // ---- Folders to lock ----------------------------------------------------------------------
  /** A show's folder and its library's folders, or null when the request can't see the show. */
  seriesFolder(id: number): { folder: string | null; roots: string[] } | null {
    const s = this.db.prepare(`SELECT s.folder, s.library_id FROM ${this.checked('series')} s WHERE s.id = ? AND EXISTS (SELECT 1 FROM ${this.checked('items')} i WHERE i.series_id = s.id)`)
      .get(id) as { folder: string | null; library_id: number } | undefined;
    return s ? { folder: s.folder, roots: this.libraryPaths(s.library_id) } : null;
  }

  /** An album's folder and the library folder it was found in, or null when the request can't see it. */
  albumFolder(id: number): { folder: string; roots: string[] } | null {
    if (!this.album(id)) return null;
    const a = this.db.prepare('SELECT path, root FROM albums WHERE id = ?').get(id) as { path: string; root: string };
    return { folder: a.path, roots: [a.root] };
  }

  // ---- Media & Artwork Lookups ------------------------------------------------------------
  findItem(id: number): ItemRow | null {
    return (this.stmt(`SELECT * FROM ${this.checked('items')} WHERE id = ?`).get(id) as ItemRow | undefined) ?? null;
  }

  /** Which of these video items still exist, locked or not, so cached artwork of removed ones can be deleted. */
  existingItemIds(ids: Set<number>): Set<number> {
    const rows = this.stmt('SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([...ids])) as { id: number }[];
    return new Set(rows.map((r) => r.id));
  }

  /** An item's file and library, locked or not, for deciding who may hear about it. */
  itemPath(id: number): string | null {
    return (this.stmt('SELECT path FROM items WHERE id = ?').get(id) as { path: string } | undefined)?.path ?? null;
  }

  itemLocation(id: number): { path: string; libraryId: number } | null {
    const row = this.stmt('SELECT path, library_id FROM items WHERE id = ?').get(id) as { path: string; library_id: number } | undefined;
    return row ? { path: row.path, libraryId: row.library_id } : null;
  }

  /** Every movie, locked or not: the caption pass works through this list and must leave locked ones out itself. */
  captionList(): Pick<ItemRow, 'id' | 'path' | 'library_id'>[] {
    return this.stmt("SELECT id, path, library_id FROM items WHERE kind = 'movie' ORDER BY id")
      .all() as unknown as Pick<ItemRow, 'id' | 'path' | 'library_id'>[];
  }

  findImageSource(id: number): ImageSource | null {
    return (this.stmt(`SELECT ${IMAGE_COLS} FROM ${this.checked('items')} WHERE id = ?`).get(id) as ImageSource | undefined) ?? null;
  }

  /** A series' own poster, and its first episode for a thumbnail when there is none. Null when the series is gone. */
  findSeriesImageSource(seriesId: number): { posterPath: string | null; firstEpisode: ImageSource | null } | null {
    const s = this.db.prepare(`SELECT poster_path FROM ${this.checked('series')} s WHERE id = ?`).get(seriesId) as { poster_path: string | null } | undefined;
    if (!s) return null;
    const first = this.db
      .prepare(`SELECT ${IMAGE_COLS.split(', ').map((c) => `i.${c}`).join(', ')} FROM ${this.checked('items')} i WHERE i.series_id = ? ${EPISODE_ORDER} LIMIT 1`)
      .get(seriesId) as ImageSource | undefined;
    if (!first && this.hidesAnything()) return null;
    return { posterPath: s.poster_path, firstEpisode: first ?? null };
  }

  // ---- Watch State ------------------------------------------------------------------------
  /** Current monotonic watch-state cursor for SSE catch-up. */
  watchCursor(userId: number): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(change_seq), 0) AS seq FROM progress WHERE user_id = ?')
      .get(userId) as { seq: number };
    return row.seq;
  }

  recordProgress(userId: number, itemId: number, rawPosition: number, durationHint = 0) {
    const item = this.findItem(itemId);
    if (!item) return null;
    const raw = Number(rawPosition);
    const duration = item.duration || Number(durationHint) || 0;
    const clamped = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const position = duration > 0 ? Math.min(clamped, duration) : clamped;
    const finished = duration > 0 && position / duration >= 0.9;
    // Ignore accidental early clicks on long-form media (<15s on >=5m videos) so they don't clutter Continue Watching.
    const tooEarly = !finished && duration >= 300 && position < 15;
    const resume = finished || tooEarly ? 0 : position;
    const updatedAt = now();

    // Avoid bumping the SSE cursor or emitting redundant events on identical duplicate writes.
    const prev = this.db
      .prepare('SELECT position, watched FROM progress WHERE user_id = ? AND item_id = ?')
      .get(userId, item.id) as { position: number; watched: number } | undefined;
    const watchedInt = finished ? 1 : 0;
    if (prev && prev.position === resume && prev.watched === watchedInt) {
      return { watched: finished, position: resume };
    }

    const seq = this.watchCursor(userId) + 1;
    this.db.prepare(
      `INSERT INTO progress (user_id, item_id, position, watched, updated_at, change_seq) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, item_id) DO UPDATE SET
         position = excluded.position,
         watched = excluded.watched,
         updated_at = excluded.updated_at,
         change_seq = excluded.change_seq`,
    ).run(userId, item.id, resume, watchedInt, updatedAt, seq);
    this.onWatchChange([{ itemId: item.id, position, resume, watched: watchedInt, updatedAt }], seq);
    return { watched: finished, position: resume };
  }

  setItemWatched(userId: number, itemId: number, watched: boolean) {
    const item = this.findItem(itemId);
    if (!item) return null;
    this.setWatchedIds(userId, [item.id], watched);
    return { watched };
  }

  setSeriesWatched(userId: number, seriesId: number, watched: boolean, season?: number | null) {
    const itemsTbl = this.checked('items');
    const ids = (season === undefined
      ? this.db.prepare(`SELECT id FROM ${itemsTbl} WHERE series_id = ?`).all(seriesId)
      : this.db.prepare(`SELECT id FROM ${itemsTbl} WHERE series_id = ? AND season IS ?`).all(seriesId, season)) as { id: number }[];
    this.setWatchedIds(userId, ids.map((r) => r.id), watched);
    return { watched, count: ids.length };
  }

  /** Watch state changed strictly after a monotonic cursor. */
  watchStateSince(userId: number, since: number): WatchState[] {
    const rows = this.db
      .prepare(`SELECT item_id, position, watched, updated_at FROM progress WHERE user_id = ? AND change_seq > ?
        AND item_id IN (SELECT id FROM ${this.itemsTable()}) ORDER BY change_seq ASC`)
      .all(userId, since) as { item_id: number; position: number; watched: number; updated_at: number }[];
    return rows.map((r) => ({ itemId: r.item_id, position: r.position, resume: r.position, watched: r.watched ? 1 : 0, updatedAt: r.updated_at }));
  }

  private setWatchedIds(userId: number, ids: number[], watched: boolean) {
    if (!ids.length) return;
    const t = now();
    let seq = 0;
    this.transaction(() => {
      seq = this.watchCursor(userId) + 1;
      const stmt = this.db.prepare(
        `INSERT INTO progress (user_id, item_id, position, watched, updated_at, change_seq) VALUES (?, ?, 0, ?, ?, ?)
         ON CONFLICT (user_id, item_id) DO UPDATE SET
           position = 0,
           watched = excluded.watched,
           updated_at = excluded.updated_at,
           change_seq = excluded.change_seq`,
      );
      for (const id of ids) stmt.run(userId, id, watched ? 1 : 0, t, seq);
    });
    this.onWatchChange(ids.map((itemId) => ({ itemId, position: 0, resume: 0, watched: watched ? 1 : 0, updatedAt: t })), seq);
  }

  // ---- Photos -----------------------------------------------------------------------------
  private albums(libraryId: number, kind: Gallery = 'photos'): AlbumSummary[] {
    const table = this.galleryRows(kind);
    const albumsTbl = this.albumsTable();
    if (kind !== 'models') {
      // The cover is one index lookup per album, not a ranking of every photo. Each part reads the filtered tables, so
      // a locked photo is never counted and never the cover.
      const rows = this.db.prepare(
        `SELECT a.*, s.n, s.first, s.last, c.id AS cover, c.mtime AS cover_mtime
         FROM ${albumsTbl} a
         JOIN (
           SELECT album_id, COUNT(*) AS n, MIN(shot_at) AS first, MAX(shot_at) AS last
           FROM ${table}
           WHERE album_id IN (SELECT id FROM ${albumsTbl} WHERE library_id = ?)
           GROUP BY album_id
         ) s ON s.album_id = a.id
         JOIN ${table} c ON c.id = (
           SELECT p.id FROM ${table} p WHERE p.album_id = a.id
           ORDER BY p.shot_at DESC, p.sort_name DESC, p.id DESC LIMIT 1
         )
         WHERE a.library_id = ?
         ORDER BY a.sort_name, a.id`,
      ).all(libraryId, libraryId) as unknown as AlbumListRow[];
      return rows.map((r) => albumSummary(r, kind));
    }
    const rows = this.stmt(
      `SELECT a.*, s.n, s.first, s.last, s.bytes, s.helper_count, s.max_size, s.formats,
              c.id AS cover, c.mtime AS cover_mtime, c.name AS cover_name,
              CASE WHEN o.model_id IS NOT NULL THEN 1 END AS cover_override,
              CASE WHEN p.album_id IS NOT NULL THEN 1 END AS pinned,
              CASE WHEN h.album_id IS NOT NULL THEN 1 END AS hidden,
              (SELECT GROUP_CONCAT(t.tag, char(10)) FROM album_tags t WHERE t.album_id = a.id) AS tags
       FROM ${albumsTbl} a
       JOIN (
         SELECT album_id, COUNT(*) AS n, MIN(changed_at) AS first, MAX(changed_at) AS last, SUM(size) AS bytes,
                SUM(CASE WHEN size < ${HELPER_MODEL_MAX_BYTES} THEN 1 ELSE 0 END) AS helper_count,
                MAX(size) AS max_size,
                GROUP_CONCAT(DISTINCT format) AS formats
         FROM ${table}
         WHERE album_id IN (SELECT id FROM ${albumsTbl} WHERE library_id = ?)
         GROUP BY album_id
       ) s ON s.album_id = a.id
       JOIN ${table} c ON c.id = ${modelCover(table, 'm.album_id = a.id', [
         'm.id = (SELECT model_id FROM album_cover_overrides WHERE album_id = a.id)',
         `${MODEL_NOT_FAILED} AND ${MODEL_DRAWABLE}`, MODEL_NOT_FAILED, 'TRUE',
       ])}
       LEFT JOIN album_cover_overrides o ON o.album_id = a.id AND o.model_id = c.id
       LEFT JOIN album_pins p ON p.album_id = a.id
       LEFT JOIN hidden_albums h ON h.album_id = a.id
       WHERE a.library_id = ?
       ORDER BY a.sort_name, a.id`,
    ).all(libraryId, libraryId) as unknown as AlbumListRow[];
    return rows.map((r) => albumSummary(r, 'models'));
  }

  private allPhotosSummary(libraryId: number) {
    const photosTbl = this.photosTable();
    const totals = this.db
      .prepare(`SELECT COUNT(*) AS n, MIN(shot_at) AS first, MAX(shot_at) AS last FROM ${photosTbl} WHERE library_id = ?`)
      .get(libraryId) as { n: number; first: number | null; last: number | null };
    const cover = this.db.prepare(`SELECT p.id, p.mtime FROM ${photosTbl} p WHERE p.library_id = ? ${ALL_ORDER} LIMIT 1`)
      .get(libraryId) as { id: number; mtime: number } | undefined;
    return {
      count: totals.n, cover: cover ? `/api/photos/${cover.id}/thumb?v=${cover.mtime}` : null,
      firstShotAt: totals.first, lastShotAt: totals.last,
    };
  }

  /** Whether an album holds photos or 3D models, or null when there's no such album. */
  albumKind(albumId: number): Gallery | null {
    const row = this.db.prepare(`SELECT l.type FROM ${this.checked('albums')} a JOIN libraries l ON l.id = a.library_id WHERE a.id = ?`).get(albumId) as
      { type: LibraryType } | undefined;
    return row && isGallery(row.type) ? row.type : null;
  }

  album(albumId: number): AlbumSummary | null {
    const kind = this.albumKind(albumId);
    if (!kind) return null;
    const { date } = GALLERY[kind];
    const table = this.checked(kind);
    if (kind !== 'models') {
      const row = this.db.prepare(
        `SELECT a.*, COUNT(p.id) AS n, MIN(p.${date}) AS first, MAX(p.${date}) AS last, SUM(p.size) AS bytes, NULL AS cover, NULL AS cover_mtime
         FROM ${this.checked('albums')} a LEFT JOIN ${table} p ON p.album_id = a.id WHERE a.id = ? GROUP BY a.id`,
      ).get(albumId) as AlbumListRow | undefined;
      if (row && !row.n && this.hidesAnything()) return null;
      return row ? albumSummary(row, kind) : null;
    }
    const row = this.stmt(
      `WITH ranked AS (
         SELECT m.album_id, m.id, m.mtime, m.size, m.name, m.format, m.changed_at AS d,
                ROW_NUMBER() OVER (PARTITION BY m.album_id ORDER BY ${MODEL_COVER_ORDER_JOINED}) AS rn
         FROM ${table} m
         LEFT JOIN album_cover_overrides o ON o.album_id = m.album_id AND o.model_id = m.id
         LEFT JOIN model_thumb_failures f ON f.model_id = m.id AND f.mtime = m.mtime
         WHERE m.album_id = ?
       ),
       stats AS (
         SELECT album_id, COUNT(*) AS n, MIN(d) AS first, MAX(d) AS last, SUM(size) AS bytes,
                SUM(CASE WHEN size < ${HELPER_MODEL_MAX_BYTES} THEN 1 ELSE 0 END) AS helper_count,
                MAX(size) AS max_size,
                GROUP_CONCAT(DISTINCT format) AS formats,
                MAX(CASE WHEN rn = 1 THEN id END) AS cover,
                MAX(CASE WHEN rn = 1 THEN mtime END) AS cover_mtime,
                MAX(CASE WHEN rn = 1 THEN name END) AS cover_name
         FROM ranked
         GROUP BY album_id
       )
       SELECT a.*, COALESCE(s.n, 0) AS n, s.first, s.last, s.bytes, s.helper_count, s.max_size, s.formats,
              s.cover, s.cover_mtime, s.cover_name,
              CASE WHEN o.model_id IS NOT NULL THEN 1 END AS cover_override,
              CASE WHEN p.album_id IS NOT NULL THEN 1 END AS pinned,
              CASE WHEN h.album_id IS NOT NULL THEN 1 END AS hidden,
              (SELECT GROUP_CONCAT(t.tag, char(10)) FROM album_tags t WHERE t.album_id = a.id) AS tags
       FROM ${this.checked('albums')} a
       LEFT JOIN stats s ON s.album_id = a.id
       LEFT JOIN album_cover_overrides o ON o.album_id = a.id AND o.model_id = s.cover
       LEFT JOIN album_pins p ON p.album_id = a.id
       LEFT JOIN hidden_albums h ON h.album_id = a.id
       WHERE a.id = ?`,
    ).get(albumId, albumId) as AlbumListRow | undefined;
    if (row && !row.n && this.hidesAnything()) return null;
    return row ? albumSummary(row, 'models') : null;
  }

  /** A page of photos: an album oldest first, or a whole library newest first. */
  photoPage(scope: PhotoScope, offset: number, limit: number) {
    const photosTbl = 'albumId' in scope ? this.checked('photos') : this.photosTable();
    const [where, id, order] = 'albumId' in scope
      ? ['p.album_id = ?', scope.albumId, ALBUM_ORDER]
      : ['p.library_id = ?', scope.libraryId, ALL_ORDER];
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ${photosTbl} p WHERE ${where}`).get(id) as { n: number }).n;
    const rows = this.db.prepare(`SELECT ${PHOTO_COLS} FROM ${photosTbl} p WHERE ${where} ${order} LIMIT ? OFFSET ?`)
      .all(id, limit, offset) as unknown as PhotoListRow[];
    return { total, offset, photos: rows.map(photoSummary) };
  }

  findPhoto(id: number): PhotoRow | null {
    return (this.stmt(`SELECT * FROM ${this.checked('photos')} WHERE id = ?`).get(id) as PhotoRow | undefined) ?? null;
  }

  /** One photo with its neighbours in `scope`, so the viewer can step through without loading the whole list. */
  photoDetail(id: number, scope: 'album' | 'all') {
    const p = this.findPhoto(id);
    if (!p) return null;
    const photosTbl = scope === 'album' ? this.checked('photos') : this.photosTable();
    const [where, key] = scope === 'album' ? ['album_id = ?', p.album_id] : ['library_id = ?', p.library_id];
    const before = '(shot_at, sort_name, id) < (?, ?, ?)';
    const after = '(shot_at, sort_name, id) > (?, ?, ?)';
    const at = [p.shot_at, p.sort_name, p.id];
    const neighbour = (cmp: string, dir: string) => this.db
      .prepare(`SELECT id, mtime FROM ${photosTbl} WHERE ${where} AND ${cmp} ORDER BY shot_at ${dir}, sort_name ${dir}, id ${dir} LIMIT 1`)
      .get(key, ...at) as { id: number; mtime: number } | undefined;
    const countWhere = (cmp: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${photosTbl} WHERE ${where} AND ${cmp}`)
      .get(key, ...at) as { n: number }).n;
    // Albums run oldest first and All Photos newest first, so "previous" means the opposite comparison in each.
    const ascending = scope === 'album';
    const prevRow = ascending ? neighbour(before, 'DESC') : neighbour(after, 'ASC');
    const nextRow = ascending ? neighbour(after, 'ASC') : neighbour(before, 'DESC');
    const index = countWhere(ascending ? before : after);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ${photosTbl} WHERE ${where}`).get(key) as { n: number }).n;
    const album = this.db.prepare('SELECT * FROM albums WHERE id = ?').get(p.album_id) as unknown as AlbumRow;
    return {
      ...photoSummary(p),
      libraryId: p.library_id,
      albumName: album.name,
      camera: p.camera,
      path: p.path,
      previous: prevRow?.id ?? null,
      next: nextRow?.id ?? null,
      previousMtime: prevRow?.mtime ?? null,
      nextMtime: nextRow?.mtime ?? null,
      index,
      total,
    };
  }

  /** The file times of these photos, locked or not, so cached thumbnails of removed or changed ones can be deleted. */
  photoVersions(ids: Set<number>): Map<number, number> {
    return this.fileTimes('photos', ids);
  }

  /** One JSON parameter rather than one per id, which SQLite limits. */
  private fileTimes(table: 'photos' | 'models', ids: Set<number>): Map<number, number> {
    const rows = this.stmt(`SELECT id, mtime FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...ids])) as { id: number; mtime: number }[];
    return new Map(rows.map((r) => [r.id, r.mtime]));
  }

  listPhotoFiles(libraryId: number): Map<string, Pick<PhotoRow, 'id' | 'size' | 'mtime'>> {
    const rows = this.db.prepare('SELECT id, path, size, mtime FROM photos WHERE library_id = ?').all(libraryId) as unknown as
      Pick<PhotoRow, 'id' | 'path' | 'size' | 'mtime'>[];
    return new Map(rows.map(({ path: file, ...row }) => [file, row]));
  }

  ensureAlbum(libraryId: number, root: string, folder: string): number {
    const row = this.db.prepare('SELECT id, root FROM albums WHERE library_id = ? AND path = ?').get(libraryId, folder) as
      { id: number; root: string } | undefined;
    if (row) {
      if (row.root !== root) this.db.prepare('UPDATE albums SET root = ? WHERE id = ?').run(root, row.id);
      return row.id;
    }
    const name = albumName(folder);
    return Number(this.db
      .prepare('INSERT INTO albums (library_id, root, path, name, sort_name, added_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(libraryId, root, folder, name, name.toLowerCase(), now()).lastInsertRowid);
  }

  upsertPhoto(input: ScannedPhotoInput, existingId?: number) {
    const name = path.basename(input.path);
    const values = {
      library_id: input.libraryId,
      album_id: input.albumId,
      path: input.path,
      size: input.size,
      mtime: input.mtime,
      name,
      sort_name: name.toLowerCase(),
      format: input.format,
      width: input.width,
      height: input.height,
      orientation: input.orientation,
      taken_at: input.takenAt,
      shot_at: input.takenAt ?? Math.floor(input.mtime / 1000),
      camera: input.camera,
      preview_offset: input.preview?.offset ?? null,
      preview_length: input.preview?.length ?? null,
    };
    const cols = Object.keys(values);
    if (existingId) {
      this.db.prepare(`UPDATE photos SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...(Object.values(values) as any[]), existingId);
    } else {
      this.db.prepare(`INSERT INTO photos (${cols.join(', ')}, added_at) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
        .run(...(Object.values(values) as any[]), now());
    }
  }

  finalizePhotoScan(libraryId: number, removeIds: number[]) {
    this.finalizeGalleryScan('photos', libraryId, removeIds);
  }

  private finalizeGalleryScan(kind: Gallery, libraryId: number, removeIds: number[]) {
    const { table } = GALLERY[kind];
    this.transaction(() => {
      const del = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
      for (const id of removeIds) del.run(id);
      this.db.prepare(`DELETE FROM albums WHERE library_id = ? AND id NOT IN (SELECT DISTINCT album_id FROM ${table} WHERE library_id = ?)`)
        .run(libraryId, libraryId);
      this.db.prepare('UPDATE libraries SET last_scan_at = ? WHERE id = ?').run(now(), libraryId);
    });
  }

  // ---- 3D models --------------------------------------------------------------------------
  private allModelsSummary(libraryId: number) {
    const modelsTbl = this.modelsTable();
    const { n, bytes } = this.stmt(`SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM ${modelsTbl} WHERE library_id = ?`)
      .get(libraryId) as { n: number; bytes: number };
    const cover = this.stmt(
      `SELECT id, mtime FROM ${modelsTbl} WHERE id = ${modelCover(modelsTbl, 'm.library_id = ?1', [
        `${MODEL_NOT_MUTED} AND ${MODEL_NOT_FAILED} AND ${MODEL_DRAWABLE}`, `${MODEL_NOT_MUTED} AND ${MODEL_NOT_FAILED}`,
        MODEL_NOT_MUTED, 'TRUE',
      ])}`,
    ).get(libraryId) as { id: number; mtime: number } | undefined;
    return { count: n, size: bytes, cover: cover ? `/api/models/${cover.id}/thumb?v=${cover.mtime}` : null };
  }

  /** A page of models: an album by name, or a whole library newest change first, unless `by` asks for another order. */
  modelPage(scope: PhotoScope, offset: number, limit: number, by?: ModelSort) {
    const modelsTbl = 'albumId' in scope ? this.checked('models') : this.modelsTable();
    const [where, id, kind] = 'albumId' in scope
      ? ['m.album_id = ?', scope.albumId, 'album' as const]
      : ['m.library_id = ?', scope.libraryId, 'all' as const];
    const { cols, ascending } = modelOrder(kind, by);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ${modelsTbl} m WHERE ${where}`).get(id) as { n: number }).n;
    const rows = this.db.prepare(`SELECT ${MODEL_COLS} FROM ${modelsTbl} m WHERE ${where} ${modelOrderBy(cols, ascending)} LIMIT ? OFFSET ?`)
      .all(id, limit, offset) as unknown as ModelListRow[];
    return { total, offset, models: rows.map(modelSummary) };
  }

  findModel(id: number): ModelRow | null {
    return (this.stmt(`SELECT * FROM ${this.checked('models')} WHERE id = ?`).get(id) as ModelRow | undefined) ?? null;
  }

  /** One model with its neighbours in `scope`, in the same order as `modelPage`, so the viewer can step through. */
  modelDetail(id: number, scope: 'album' | 'all', by?: ModelSort) {
    const m = this.findModel(id);
    if (!m) return null;
    const modelsTbl = scope === 'album' ? this.checked('models') : this.modelsTable();
    const [where, key] = scope === 'album' ? ['album_id = ?', m.album_id] : ['library_id = ?', m.library_id];
    const { cols, ascending } = modelOrder(scope, by);
    const at = cols.map((c) => m[c]);
    const tuple = `(${cols.join(', ')})`;
    const marks = at.map(() => '?').join(', ');
    const neighbour = (cmp: '<' | '>') => (this.db
      .prepare(`SELECT id FROM ${modelsTbl} WHERE ${where} AND ${tuple} ${cmp} (${marks}) ${modelOrderBy(cols, cmp === '>')} LIMIT 1`)
      .get(key, ...at) as { id: number } | undefined)?.id ?? null;
    const count = (cmp: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${modelsTbl} WHERE ${where} AND ${tuple} ${cmp} (${marks})`)
      .get(key, ...at) as { n: number }).n;
    const previous = neighbour(ascending ? '<' : '>');
    const next = neighbour(ascending ? '>' : '<');
    const index = count(ascending ? '<' : '>');
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM ${modelsTbl} WHERE ${where}`).get(key) as { n: number }).n;
    const album = this.db.prepare('SELECT name FROM albums WHERE id = ?').get(m.album_id) as { name: string };
    return {
      ...modelSummary(m),
      libraryId: m.library_id,
      albumName: album.name,
      path: m.path,
      previous, next, index, total,
    };
  }

  /** The file times of these models, locked or not, so cached files of removed or changed ones can be deleted. */
  modelVersions(ids: Set<number>): Map<number, number> {
    return this.fileTimes('models', ids);
  }

  /** Remembers that `modelId` at `mtime` could not be rendered as a thumbnail, so folder covers pick another model. */
  recordModelThumbFailure(modelId: number, mtime: number) {
    this.db.prepare('INSERT OR REPLACE INTO model_thumb_failures (model_id, mtime) VALUES (?, ?)').run(modelId, mtime);
  }

  clearModelThumbFailure(modelId: number) {
    this.db.prepare('DELETE FROM model_thumb_failures WHERE model_id = ?').run(modelId);
  }

  clearAllModelThumbFailures() {
    this.db.prepare('DELETE FROM model_thumb_failures').run();
  }

  clearBlendThumbFailures() {
    this.db.prepare("DELETE FROM model_thumb_failures WHERE model_id IN (SELECT id FROM models WHERE format = 'blend')").run();
  }

  /** Sets or clears a manual cover model override for a 3D model album. Returns false if `modelId` is not in `albumId`. */
  setAlbumCover(albumId: number, modelId: number | null): boolean {
    if (modelId === null) {
      this.db.prepare('DELETE FROM album_cover_overrides WHERE album_id = ?').run(albumId);
      return true;
    }
    const row = this.db.prepare(`SELECT id FROM ${this.checked('models')} WHERE id = ? AND album_id = ?`).get(modelId, albumId) as { id: number } | undefined;
    if (!row) return false;
    this.db.prepare('INSERT OR REPLACE INTO album_cover_overrides (album_id, model_id) VALUES (?, ?)').run(albumId, modelId);
    return true;
  }

  /** Stars or unstars a 3D model album across devices. */
  setAlbumPinned(albumId: number, pinned: boolean) {
    if (pinned) this.db.prepare('INSERT OR REPLACE INTO album_pins (album_id, pinned_at) VALUES (?, ?)').run(albumId, now());
    else this.db.prepare('DELETE FROM album_pins WHERE album_id = ?').run(albumId);
  }

  /** Replaces custom tags on a 3D model album (normalized, deduplicated, capped at 20 tags of 32 chars). */
  setAlbumTags(albumId: number, rawTags: string[]): string[] {
    const clean: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawTags) {
      const t = raw.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 32);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      clean.push(t);
      if (clean.length >= 20) break;
    }
    clean.sort();
    this.transaction(() => {
      this.db.prepare('DELETE FROM album_tags WHERE album_id = ?').run(albumId);
      const ins = this.db.prepare('INSERT INTO album_tags (album_id, tag) VALUES (?, ?)');
      for (const tag of clean) ins.run(albumId, tag);
    });
    return clean;
  }

  /** Mutes or restores a 3D model album from the default library view (not a lock). */
  setAlbumHidden(albumId: number, hidden: boolean) {
    this.db.prepare(hidden ? 'INSERT OR IGNORE INTO hidden_albums (album_id) VALUES (?)' : 'DELETE FROM hidden_albums WHERE album_id = ?').run(albumId);
  }

  /**
   * Top non-failed cover candidates for every non-hidden 3D model album, ordered largest album first, for background
   * pre-warming. Callers must check folder locks on each returned model before touching it.
   */
  modelCoverCandidates(limitPerAlbum = 4): ModelRow[][] {
    const rows = this.stmt(
      `WITH ranked AS (
         SELECT m.*,
                SUM(m.size) OVER (PARTITION BY m.album_id) AS album_bytes,
                ROW_NUMBER() OVER (PARTITION BY m.album_id ORDER BY ${MODEL_COVER_ORDER_JOINED}) AS rn
         FROM models m
         LEFT JOIN hidden_albums h ON h.album_id = m.album_id
         LEFT JOIN model_thumb_failures f ON f.model_id = m.id AND f.mtime = m.mtime
         LEFT JOIN album_cover_overrides o ON o.album_id = m.album_id AND o.model_id = m.id
         WHERE h.album_id IS NULL AND f.model_id IS NULL
       )
       SELECT id, library_id, album_id, path, size, mtime, name, sort_name, format, changed_at, added_at
       FROM ranked
       WHERE rn <= ?
       ORDER BY album_bytes DESC, album_id ASC, rn ASC`,
    ).all(limitPerAlbum) as unknown as ModelRow[];
    const byAlbum = new Map<number, ModelRow[]>();
    for (const row of rows) {
      let list = byAlbum.get(row.album_id);
      if (!list) {
        list = [];
        byAlbum.set(row.album_id, list);
      }
      list.push(row);
    }
    return [...byAlbum.values()];
  }

  listModelFiles(libraryId: number): Map<string, Pick<ModelRow, 'id' | 'size' | 'mtime'>> {
    const rows = this.db.prepare('SELECT id, path, size, mtime FROM models WHERE library_id = ?').all(libraryId) as unknown as
      Pick<ModelRow, 'id' | 'path' | 'size' | 'mtime'>[];
    return new Map(rows.map(({ path: file, ...row }) => [file, row]));
  }

  upsertModel(input: ScannedModelInput, existingId?: number) {
    const name = path.basename(input.path);
    const values = {
      library_id: input.libraryId,
      album_id: input.albumId,
      path: input.path,
      size: input.size,
      mtime: input.mtime,
      name,
      sort_name: name.toLowerCase(),
      format: input.format,
      changed_at: Math.floor(input.mtime / 1000),
    };
    const cols = Object.keys(values);
    if (existingId) {
      this.db.prepare(`UPDATE models SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...(Object.values(values) as any[]), existingId);
    } else {
      this.db.prepare(`INSERT INTO models (${cols.join(', ')}, added_at) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
        .run(...(Object.values(values) as any[]), now());
    }
  }

  finalizeModelScan(libraryId: number, removeIds: number[]) {
    this.finalizeGalleryScan('models', libraryId, removeIds);
  }

  // ---- Scanner Persistence ----------------------------------------------------------------
  listLibraryFiles(libraryId: number): Map<string, LibraryFileEntry> {
    const existing = new Map<string, LibraryFileEntry>();
    const rows = this.db.prepare(
      'SELECT id, path, size, mtime, external_subs, poster_path, title, year, season, episode, series_id FROM items WHERE library_id = ?',
    ).all(libraryId) as unknown as (LibraryFileEntry & { path: string })[];
    for (const { path: file, ...row } of rows) existing.set(file, row);
    return existing;
  }

  ensureSeries(libraryId: number, title: string, sortKey: string, year: number | null, folder: string | null, poster: string | null): number {
    const row = this.db.prepare('SELECT id, poster_path FROM series WHERE library_id = ? AND sort_title = ?').get(libraryId, sortKey) as
      | { id: number; poster_path: string | null }
      | undefined;
    if (row) {
      if (poster !== row.poster_path) this.db.prepare('UPDATE series SET poster_path = ? WHERE id = ?').run(poster, row.id);
      return row.id;
    }
    const r = this.db
      .prepare('INSERT INTO series (library_id, title, sort_title, year, folder, poster_path, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(libraryId, title, sortKey, year, folder, poster, now());
    return Number(r.lastInsertRowid);
  }

  upsertScannedItem(input: ScannedItemInput, existingId?: number) {
    const probeJson = JSON.stringify({ streams: input.probeStreams.map(slimStream), format: { format_name: input.formatName } });
    const externalSubsJson = JSON.stringify(input.externalSubs);
    const summary = summarizeItemColumns(probeJson, externalSubsJson);
    const values = {
      library_id: input.libraryId,
      series_id: input.seriesId,
      kind: input.kind,
      path: input.path,
      size: input.size,
      mtime: input.mtime,
      title: input.title,
      sort_title: input.sortTitle,
      year: input.year,
      season: input.season,
      episode: input.episode,
      duration: input.duration,
      container: input.container,
      video_codec: input.videoCodec,
      audio_codec: input.audioCodec,
      width: input.width,
      height: input.height,
      bitrate: input.bitrate,
      probe_json: probeJson,
      external_subs: externalSubsJson,
      poster_path: input.posterPath,
      audio_languages: summary.audio_languages,
      hdr: summary.hdr,
      has_subs: summary.has_subs,
    };
    const cols = Object.keys(values);
    if (existingId) {
      this.db
        .prepare(`UPDATE items SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...(Object.values(values) as any[]), existingId);
    } else {
      this.db
        .prepare(`INSERT INTO items (${cols.join(', ')}, added_at) VALUES (${cols.map(() => '?').join(', ')}, ?)`)
        .run(...(Object.values(values) as any[]), now());
    }
  }

  refreshItemSidecars(id: number, input: SidecarRefreshInput) {
    const externalSubsJson = JSON.stringify(input.externalSubs);
    let hasSubs = input.externalSubs.length > 0 ? 1 : 0;
    if (!hasSubs) {
      const row = this.db.prepare('SELECT probe_json FROM items WHERE id = ?').get(id) as { probe_json: string | null } | undefined;
      hasSubs = summarizeItemColumns(row?.probe_json, externalSubsJson).has_subs;
    }
    this.db
      .prepare(
        `UPDATE items SET external_subs = ?, poster_path = ?, title = ?, year = ?, season = ?, episode = ?, series_id = ?,
           sort_title = ?, has_subs = ? WHERE id = ?`,
      )
      .run(
        externalSubsJson, input.posterPath, input.title, input.year, input.season, input.episode,
        input.seriesId, input.sortTitle, hasSubs, id,
      );
  }

  relocateScannedItem(id: number, file: string) {
    this.db.prepare('UPDATE items SET path = ? WHERE id = ?').run(file, id);
  }

  rootMounts(libraryId: number) {
    const rows = this.db.prepare('SELECT root, mount FROM root_mounts WHERE library_id = ?').all(libraryId) as { root: string; mount: string }[];
    return new Map(rows.map(({ root, mount }) => [root, mount]));
  }

  rememberRootMount(libraryId: number, root: string, mount: string) {
    this.db.prepare('INSERT OR REPLACE INTO root_mounts(library_id, root, mount) VALUES (?, ?, ?)').run(libraryId, root, mount);
  }

  finalizeLibraryScan(libraryId: number, removeIds: number[]) {
    this.transaction(() => {
      const del = this.db.prepare('DELETE FROM items WHERE id = ?');
      for (const id of removeIds) del.run(id);
      this.db.exec('DELETE FROM series WHERE id NOT IN (SELECT DISTINCT series_id FROM items WHERE series_id IS NOT NULL)');
      this.db.prepare('UPDATE libraries SET last_scan_at = ? WHERE id = ?').run(now(), libraryId);
    });
  }

  saveRootScans(libraryId: number, roots: RootScanRecord[]) {
    this.transaction(() => {
      const keep = new Set(roots.map((r) => r.root));
      const prev = this.db
        .prepare('SELECT root, last_success_at FROM root_scans WHERE library_id = ?')
        .all(libraryId) as { root: string; last_success_at: number | null }[];
      const prevSuccess = new Map(prev.map((r) => [r.root, r.last_success_at]));
      const del = this.db.prepare('DELETE FROM root_scans WHERE library_id = ? AND root = ?');
      const forgetMount = this.db.prepare('DELETE FROM root_mounts WHERE library_id = ? AND root = ?');
      for (const p of prev) {
        if (keep.has(p.root)) continue;
        del.run(libraryId, p.root);
        forgetMount.run(libraryId, p.root);
      }
      const upsert = this.db.prepare(
        `INSERT INTO root_scans (library_id, root, state, last_attempt_at, last_success_at, added, updated, removed, retained, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (library_id, root) DO UPDATE SET
           state = excluded.state,
           last_attempt_at = excluded.last_attempt_at,
           last_success_at = excluded.last_success_at,
           added = excluded.added,
           updated = excluded.updated,
           removed = excluded.removed,
           retained = excluded.retained,
           reason = excluded.reason`,
      );
      for (const r of roots) {
        const lastSuccess = r.state === 'online' ? r.lastAttemptAt : (r.lastSuccessAt ?? prevSuccess.get(r.root) ?? null);
        r.lastSuccessAt = lastSuccess;
        upsert.run(libraryId, r.root, r.state, r.lastAttemptAt, lastSuccess, r.added, r.updated, r.removed, r.retained, r.reason);
      }
    });
  }

  listRootScans(libraryId?: number): RootScanRecord[] {
    const sql = libraryId === undefined
      ? 'SELECT library_id, root, state, last_attempt_at, last_success_at, added, updated, removed, retained, reason FROM root_scans ORDER BY library_id, root'
      : 'SELECT library_id, root, state, last_attempt_at, last_success_at, added, updated, removed, retained, reason FROM root_scans WHERE library_id = ? ORDER BY root';
    const rows = (libraryId === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(libraryId)) as {
      library_id: number;
      root: string;
      state: RootScanState;
      last_attempt_at: number;
      last_success_at: number | null;
      added: number;
      updated: number;
      removed: number;
      retained: number;
      reason: string | null;
    }[];
    return rows.map((r) => ({
      libraryId: r.library_id,
      root: r.root,
      state: r.state,
      lastAttemptAt: r.last_attempt_at,
      lastSuccessAt: r.last_success_at,
      added: r.added,
      updated: r.updated,
      removed: r.removed,
      retained: r.retained,
      reason: r.reason,
    }));
  }
}
