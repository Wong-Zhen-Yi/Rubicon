import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { now, tx, type ItemRow, type LibraryRow, type LibraryType, type SeriesRow } from './db.ts';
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

/** What the scanner needs from the catalog. Tests can hand the scanner a fake. */
export interface CatalogStore {
  getLibrary(id: number): LibraryInfo | null;
  listLibraryIds(): number[];
  listLibraryFiles(libraryId: number): Map<string, Pick<ItemRow, 'id' | 'size' | 'mtime'>>;
  ensureSeries(libraryId: number, title: string, sortKey: string, year: number | null, folder: string | null, poster: string | null): number;
  upsertScannedItem(input: ScannedItemInput, existingId?: number): void;
  refreshItemSidecars(id: number, input: SidecarRefreshInput): void;
  finalizeLibraryScan(libraryId: number, removeIds: number[]): void;
  saveRootScans?(libraryId: number, roots: RootScanRecord[]): void;
  listRootScans?(libraryId?: number): RootScanRecord[];
  rootMounts?(libraryId: number): Map<string, string>;
  rememberRootMount?(libraryId: number, root: string, mount: string): void;
  relocateScannedItem?(id: number, file: string): void;
}

type ProgressCols = {
  p_position: number | null; p_watched: number | null; p_updated: number | null; series_title?: string;
  /** English versions from the translations table, when there are any. */
  title_en?: string | null; series_title_en?: string | null;
};
type SummaryRow = Pick<ItemRow, 'id' | 'kind' | 'library_id' | 'series_id' | 'title' | 'year' | 'season' | 'episode' | 'duration' | 'height' | 'size' | 'added_at' | 'probe_json' | 'external_subs'> & ProgressCols;
type ItemWithProgress = ItemRow & ProgressCols;
type SeriesListRow = Pick<SeriesRow, 'id' | 'library_id' | 'title' | 'year'> & {
  title_en?: string | null;
  episodes: number;
  watched: number | null;
  last_added: number;
  seasons: number;
  last_watched: number | null;
};

const PROGRESS_JOIN = `
  LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
  LEFT JOIN series s ON s.id = i.series_id
  LEFT JOIN translations ti ON ti.source = i.title
  LEFT JOIN translations ts ON ts.source = s.title`;

const ITEM_SELECT = `
  SELECT i.*, p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title,
         ti.english AS title_en, ts.english AS series_title_en
  FROM items i ${PROGRESS_JOIN}`;

const SUMMARY_SELECT = `
  SELECT i.id, i.kind, i.library_id, i.series_id, i.title, i.year, i.season, i.episode, i.duration, i.height, i.size, i.added_at, i.probe_json, i.external_subs,
         p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title,
         ti.english AS title_en, ts.english AS series_title_en
  FROM items i ${PROGRESS_JOIN}`;

/** Episode order everywhere: by season, then episode, unnumbered ones last, then by file name. */
const EPISODE_ORDER = 'ORDER BY i.season IS NULL, i.season, i.episode IS NULL, i.episode, i.sort_title';
const ITEM_LAST_WATCHED = 'CASE WHEN p.watched = 1 OR p.position > 0 THEN p.updated_at END';
const WATCHED_COUNT = 'SUM(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END)';
const SERIES_SELECT = `
  SELECT s.id, s.library_id, s.title, s.year, COUNT(i.id) AS episodes, ${WATCHED_COUNT} AS watched,
         COUNT(i.id) - ${WATCHED_COUNT} AS unwatched_count,
         MAX(i.added_at) AS last_added, COUNT(DISTINCT i.season) AS seasons, MAX(${ITEM_LAST_WATCHED}) AS last_watched,
         ts.english AS title_en
  FROM series s JOIN items i ON i.series_id = s.id
  LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
  LEFT JOIN translations ts ON ts.source = s.title`;

/**
 * Tables for English titles and view choices. They live here rather than in db.ts because a headless server
 * loads this module on demand: after an update, a server started on the old code still has the old db.ts
 * (and its schema) in memory, and would otherwise pair it with this catalog until it restarts.
 */
export function ensureCatalogTables(db: DatabaseSync) {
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
    );`);
  const progressCols = db.prepare('PRAGMA table_info(progress)').all() as { name: string }[];
  if (!progressCols.some((c) => c.name === 'change_seq')) {
    db.exec('ALTER TABLE progress ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS progress_seq ON progress(user_id, change_seq)');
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
  return { id: l.id, name: l.name, type: l.type, lastScanAt: l.last_scan_at, paths: parseLibraryPaths(l.paths) };
}

function itemSummary(r: SummaryRow, english = false): ItemSummary {
  const streams: ProbeStream[] = r.probe_json ? JSON.parse(r.probe_json).streams ?? [] : [];
  const languages = streams.flatMap(s => s.codec_type === 'audio' && s.tags?.language ? [s.tags.language] : []);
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
    languages: [...new Set(languages)],
    hdr: isHdrTransfer(primaryVideoStream(streams)?.color_transfer),
    hasSubs: streams.some(s => s.codec_type === 'subtitle') || parseExternalSubs(r.external_subs).length > 0,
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

export class Catalog implements CatalogStore {
  private db: DatabaseSync;
  /** Show English titles from the translations table in place of the originals (config translateTitles). */
  englishTitles = false;
  /** Called after watch state changes, whichever device changed it. */
  onWatchChange: (changes: WatchState[], cursor: number) => void = () => {};

  constructor(db: DatabaseSync) {
    this.db = db;
    ensureCatalogTables(db);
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
    const tally = (sql: string) => new Map((this.db.prepare(sql).all() as { id: number; n: number }[]).map((r) => [r.id, r.n]));
    const items = tally('SELECT library_id AS id, COUNT(*) AS n FROM items GROUP BY library_id');
    const series = tally('SELECT library_id AS id, COUNT(*) AS n FROM series GROUP BY library_id');
    return rows.map((l) => ({ ...libraryOut(l), count: (l.type === 'movies' ? items : series).get(l.id) ?? 0 }));
  }

  listLibraryIds(): number[] {
    return (this.db.prepare('SELECT id FROM libraries').all() as { id: number }[]).map((r) => r.id);
  }

  getLibrary(id: number): LibraryInfo | null {
    const row = this.getLibraryRow(id);
    return row ? libraryOut(row) : null;
  }

  private getLibraryRow(id: number): LibraryRow | null {
    return (this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as LibraryRow | undefined) ?? null;
  }

  createLibrary(name: string, type: LibraryType, paths: string[]): LibraryInfo {
    const res = this.db
      .prepare('INSERT INTO libraries (name, type, paths, created_at) VALUES (?, ?, ?, ?)')
      .run(name, type, JSON.stringify(paths), now());
    const id = Number(res.lastInsertRowid);
    return libraryOut(this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow);
  }

  updateLibrary(id: number, name: string, paths: string[]): LibraryInfo | null {
    const lib = this.getLibraryRow(id);
    if (!lib) return null;
    this.db.prepare('UPDATE libraries SET name = ?, paths = ? WHERE id = ?').run(name, JSON.stringify(paths), id);
    return libraryOut(this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow);
  }

  deleteLibrary(id: number) {
    this.db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
  }

  // ---- Browsing & Search ------------------------------------------------------------------
  browseLibrary(userId: number, libraryId: number, sort: string | null = null, order: string | null = null) {
    const lib = this.getLibraryRow(libraryId);
    if (!lib) return null;
    if (lib.type === 'movies') {
      const items = this.db
        .prepare(`${SUMMARY_SELECT} WHERE i.library_id = ? ${orderBy(this.englishTitles ? MOVIE_SORTS_EN : MOVIE_SORTS, sort, order, 'i.sort_title, i.id')}`)
        .all(userId, lib.id) as unknown as SummaryRow[];
      return { library: libraryOut(lib), items: items.map(this.item) };
    }
    const series = this.db
      .prepare(`${SERIES_SELECT} WHERE s.library_id = ? GROUP BY s.id ${orderBy(this.englishTitles ? SERIES_SORTS_EN : SERIES_SORTS, sort, order, 's.sort_title')}`)
      .all(userId, lib.id) as unknown as SeriesListRow[];
    return { library: libraryOut(lib), series: series.map(this.series) };
  }

  episodesOf(userId: number, seriesId: number): ItemSummary[] {
    const rows = this.db
      .prepare(`${SUMMARY_SELECT} WHERE i.series_id = ? ${EPISODE_ORDER}`)
      .all(userId, seriesId) as unknown as SummaryRow[];
    return rows.map(this.item);
  }

  private libraryMovies(userId: number, libraryId: number): ItemSummary[] {
    const rows = this.db
      .prepare(`${SUMMARY_SELECT} WHERE i.library_id = ? AND i.series_id IS NULL ORDER BY i.sort_title, i.id`)
      .all(userId, libraryId) as unknown as SummaryRow[];
    return rows.map(this.item);
  }

  getSeriesDetail(userId: number, seriesId: number) {
    const s = this.db
      .prepare('SELECT s.*, ts.english AS title_en FROM series s LEFT JOIN translations ts ON ts.source = s.title WHERE s.id = ?')
      .get(seriesId) as (SeriesRow & { title_en: string | null }) | undefined;
    if (!s) return null;
    const episodes = this.episodesOf(userId, seriesId);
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
    const row = this.db.prepare(`${ITEM_SELECT} WHERE i.id = ?`).get(userId, itemId) as ItemWithProgress | undefined;
    if (!row) return null;
    let next: ItemSummary | null = null;
    let previous: ItemSummary | null = null;
    if (row.series_id) {
      const eps = this.episodesOf(userId, row.series_id);
      const i = eps.findIndex((e) => e.id === itemId);
      next = i >= 0 ? eps[i + 1] ?? null : null;
      previous = i > 0 ? eps[i - 1] : null;
    } else {
      const siblings = this.libraryMovies(userId, row.library_id);
      const i = siblings.findIndex((m) => m.id === itemId);
      next = i >= 0 ? siblings[i + 1] ?? null : null;
      previous = i > 0 ? siblings[i - 1] : null;
    }
    return {
      ...this.item(row),
      libraryName: this.getLibrary(row.library_id)?.name ?? null,
      fileName: path.basename(row.path),
      path: row.path,
      media: mediaInfo(row),
      next,
      previous,
    };
  }

  surprise(userId: number) {
    const row = this.db.prepare(`${SUMMARY_SELECT} WHERE i.id = (SELECT id FROM items ORDER BY random() LIMIT 1)`)
      .get(userId) as SummaryRow | undefined;
    return row ? this.item(row) : null;
  }

  savedTitles(userId: number, keys: string[]) {
    const item = this.db.prepare(`${SUMMARY_SELECT} WHERE i.id = ?`);
    const series = this.db.prepare(`${SERIES_SELECT} WHERE s.id = ? GROUP BY s.id`);
    const titles: (SeriesSummary | ItemSummary)[] = [];
    for (const key of keys) {
      const id = Number(key.slice(1));
      if (key.startsWith('s')) {
        const row = series.get(userId, id) as SeriesListRow | undefined;
        if (row) titles.push(this.series(row));
      } else {
        const row = item.get(userId, id) as SummaryRow | undefined;
        if (row) titles.push(this.item(row));
      }
    }
    return titles;
  }

  getHome(userId: number) {
    const continueRows = this.db
      .prepare(`${SUMMARY_SELECT} WHERE p.watched = 0 AND p.position > 0 ORDER BY p.updated_at DESC LIMIT 20`)
      .all(userId) as unknown as SummaryRow[];
    const continueIds = new Set(continueRows.map((r) => r.id));

    const recentSeries = this.db
      .prepare(
        `SELECT i.series_id AS id, MAX(${ITEM_LAST_WATCHED}) AS last_watched
         FROM progress p JOIN items i ON i.id = p.item_id
         WHERE p.user_id = ? AND i.series_id IS NOT NULL
         GROUP BY i.series_id HAVING last_watched IS NOT NULL ORDER BY last_watched DESC LIMIT 20`,
      )
      .all(userId) as { id: number }[];

    const nextUp: ItemSummary[] = [];
    if (recentSeries.length) {
      const placeholders = recentSeries.map(() => '?').join(', ');
      const allEpisodes = this.db
        .prepare(`${SUMMARY_SELECT} WHERE i.series_id IN (${placeholders}) ${EPISODE_ORDER}`)
        .all(userId, ...recentSeries.map((s) => s.id)) as unknown as SummaryRow[];
      const bySeries = new Map<number, ItemSummary[]>();
      for (const row of allEpisodes) {
        const list = bySeries.get(row.series_id!) ?? [];
        list.push(this.item(row));
        bySeries.set(row.series_id!, list);
      }
      for (const s of recentSeries) {
        const eps = bySeries.get(s.id) ?? [];
        const n = nextEpisode(eps);
        if (n && !continueIds.has(n.id) && eps.some((e) => e.watched)) nextUp.push(n);
      }
    }

    const libs = this.db.prepare('SELECT * FROM libraries ORDER BY name COLLATE NOCASE').all() as unknown as LibraryRow[];
    const recent = libs.map((l) => {
      if (l.type === 'movies') {
        const items = this.db
          .prepare(`${SUMMARY_SELECT} WHERE i.library_id = ? ORDER BY i.added_at DESC, i.id DESC LIMIT 20`)
          .all(userId, l.id) as unknown as SummaryRow[];
        return { library: libraryOut(l), items: items.map(this.item) };
      }
      const series = this.db
        .prepare(`${SERIES_SELECT} WHERE s.library_id = ? GROUP BY s.id ORDER BY last_added DESC LIMIT 20`)
        .all(userId, l.id) as unknown as SeriesListRow[];
      return { library: libraryOut(l), series: series.map(this.series) };
    });
    return { continueWatching: continueRows.map(this.item), nextUp, recent };
  }

  search(userId: number, query: string) {
    const q = query.trim();
    if (!q) return { movies: [], series: [], episodes: [] };
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    // English titles are searchable only while they're shown, so a match never looks unrelated.
    const en = this.englishTitles ? like : null;
    const movies = this.db
      .prepare(`${SUMMARY_SELECT} WHERE i.kind = 'movie' AND (i.title LIKE ? ESCAPE '\\' OR ti.english LIKE ? ESCAPE '\\') ORDER BY i.sort_title LIMIT 40`)
      .all(userId, like, en) as unknown as SummaryRow[];
    const episodes = this.db
      .prepare(`${SUMMARY_SELECT} WHERE i.kind = 'episode' AND (i.title LIKE ? ESCAPE '\\' OR ti.english LIKE ? ESCAPE '\\') ORDER BY s.sort_title, i.season, i.episode LIMIT 40`)
      .all(userId, like, en) as unknown as SummaryRow[];
    const series = this.db
      .prepare(`${SERIES_SELECT} WHERE (s.title LIKE ? ESCAPE '\\' OR ts.english LIKE ? ESCAPE '\\') GROUP BY s.id ORDER BY s.sort_title LIMIT 40`)
      .all(userId, like, en) as unknown as SeriesListRow[];
    return { movies: movies.map(this.item), series: series.map(this.series), episodes: episodes.map(this.item) };
  }

  // ---- Media & Artwork Lookups ------------------------------------------------------------
  findItem(id: number): ItemRow | null {
    return (this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined) ?? null;
  }

  movieCount() {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'movie'").get()!.n);
  }

  captionMovies(afterId: number, limit: number): ItemRow[] {
    return this.db.prepare("SELECT * FROM items WHERE kind = 'movie' AND id > ? ORDER BY id LIMIT ?")
      .all(afterId, limit) as unknown as ItemRow[];
  }

  findImageSource(id: number): ImageSource | null {
    return (this.db.prepare(`SELECT ${IMAGE_COLS} FROM items WHERE id = ?`).get(id) as ImageSource | undefined) ?? null;
  }

  /** A series' own poster, and its first episode for a thumbnail when there is none. Null when the series is gone. */
  findSeriesImageSource(seriesId: number): { posterPath: string | null; firstEpisode: ImageSource | null } | null {
    const s = this.db.prepare('SELECT poster_path FROM series WHERE id = ?').get(seriesId) as { poster_path: string | null } | undefined;
    if (!s) return null;
    const first = this.db
      .prepare(`SELECT ${IMAGE_COLS.split(', ').map((c) => `i.${c}`).join(', ')} FROM items i WHERE i.series_id = ? ${EPISODE_ORDER} LIMIT 1`)
      .get(seriesId) as ImageSource | undefined;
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
    const ids = (season === undefined
      ? this.db.prepare('SELECT id FROM items WHERE series_id = ?').all(seriesId)
      : this.db.prepare('SELECT id FROM items WHERE series_id = ? AND season IS ?').all(seriesId, season)) as { id: number }[];
    this.setWatchedIds(userId, ids.map((r) => r.id), watched);
    return { watched, count: ids.length };
  }

  /** Watch state changed strictly after a monotonic cursor. */
  watchStateSince(userId: number, since: number): WatchState[] {
    const rows = this.db
      .prepare('SELECT item_id, position, watched, updated_at FROM progress WHERE user_id = ? AND change_seq > ? ORDER BY change_seq ASC')
      .all(userId, since) as { item_id: number; position: number; watched: number; updated_at: number }[];
    return rows.map((r) => ({ itemId: r.item_id, position: r.position, resume: r.position, watched: r.watched ? 1 : 0, updatedAt: r.updated_at }));
  }

  private setWatchedIds(userId: number, ids: number[], watched: boolean) {
    if (!ids.length) return;
    const t = now();
    let seq = 0;
    tx(this.db, () => {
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

  // ---- Scanner Persistence ----------------------------------------------------------------
  listLibraryFiles(libraryId: number): Map<string, Pick<ItemRow, 'id' | 'size' | 'mtime'>> {
    const existing = new Map<string, Pick<ItemRow, 'id' | 'size' | 'mtime'>>();
    const rows = this.db.prepare('SELECT id, path, size, mtime FROM items WHERE library_id = ?').all(libraryId) as unknown as
      Pick<ItemRow, 'id' | 'path' | 'size' | 'mtime'>[];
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
      probe_json: JSON.stringify({ streams: input.probeStreams.map(slimStream), format: { format_name: input.formatName } }),
      external_subs: JSON.stringify(input.externalSubs),
      poster_path: input.posterPath,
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
    this.db
      .prepare(
        `UPDATE items SET external_subs = ?, poster_path = ?, title = ?, year = ?, season = ?, episode = ?, series_id = ?,
           sort_title = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify(input.externalSubs), input.posterPath, input.title, input.year, input.season, input.episode,
        input.seriesId, input.sortTitle, id,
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
    tx(this.db, () => {
      const del = this.db.prepare('DELETE FROM items WHERE id = ?');
      for (const id of removeIds) del.run(id);
      this.db.exec('DELETE FROM series WHERE id NOT IN (SELECT DISTINCT series_id FROM items WHERE series_id IS NOT NULL)');
      this.db.prepare('UPDATE libraries SET last_scan_at = ? WHERE id = ?').run(now(), libraryId);
    });
  }

  saveRootScans(libraryId: number, roots: RootScanRecord[]) {
    tx(this.db, () => {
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
