import { DatabaseSync } from 'node:sqlite';

export type LibraryType = 'movies' | 'shows';

export interface LibraryRow {
  id: number;
  name: string;
  type: LibraryType;
  paths: string; // JSON array
  created_at: number;
  last_scan_at: number | null;
}

export interface SeriesRow {
  id: number;
  library_id: number;
  title: string;
  sort_title: string;
  year: number | null;
  folder: string | null;
  poster_path: string | null;
  added_at: number;
}

export interface ItemRow {
  id: number;
  library_id: number;
  series_id: number | null;
  kind: 'movie' | 'episode';
  path: string;
  size: number;
  mtime: number;
  title: string;
  sort_title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  duration: number | null;
  container: string | null;
  video_codec: string | null;
  audio_codec: string | null;
  width: number | null;
  height: number | null;
  bitrate: number | null;
  probe_json: string | null;
  external_subs: string; // JSON array of {path, lang, forced, format}
  poster_path: string | null;
  added_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS libraries (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('movies','shows')),
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_scan_at INTEGER
);
CREATE TABLE IF NOT EXISTS series (
  id INTEGER PRIMARY KEY,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  sort_title TEXT NOT NULL,
  year INTEGER,
  folder TEXT,
  poster_path TEXT,
  added_at INTEGER NOT NULL,
  UNIQUE (library_id, sort_title)
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  series_id INTEGER REFERENCES series(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('movie','episode')),
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  title TEXT NOT NULL,
  sort_title TEXT NOT NULL,
  year INTEGER,
  season INTEGER,
  episode INTEGER,
  duration REAL,
  container TEXT,
  video_codec TEXT,
  audio_codec TEXT,
  width INTEGER,
  height INTEGER,
  bitrate INTEGER,
  probe_json TEXT,
  external_subs TEXT NOT NULL DEFAULT '[]',
  poster_path TEXT,
  added_at INTEGER NOT NULL,
  UNIQUE (library_id, path)
);
CREATE INDEX IF NOT EXISTS items_series ON items(series_id, season, episode);
CREATE INDEX IF NOT EXISTS items_added ON items(added_at DESC);
CREATE INDEX IF NOT EXISTS items_library ON items(library_id, sort_title);
CREATE TABLE IF NOT EXISTS progress (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position REAL NOT NULL DEFAULT 0,
  watched INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX IF NOT EXISTS progress_recent ON progress(user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  paired_at INTEGER,
  device TEXT
);
`;

export function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // Sessions are paired devices; older databases lack the device name.
  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
  if (!sessionCols.some((c) => c.name === 'device')) db.exec('ALTER TABLE sessions ADD COLUMN device TEXT');
  return db;
}

export function now() {
  return Math.floor(Date.now() / 1000);
}

/** Run fn inside a transaction, rolling back if it throws. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
