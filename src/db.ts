import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type LibraryType = 'movies' | 'shows' | 'photos' | 'models';

export interface LibraryRow {
  id: number;
  name: string;
  type: LibraryType;
  paths: string; // JSON array
  created_at: number;
  last_scan_at: number | null;
  /** Photos and 3D model libraries only: search every drive instead of `paths`. */
  whole_computer: number;
}

export interface AlbumRow {
  id: number;
  library_id: number;
  /** The library root (or computer root) the album's folder is under. */
  root: string;
  path: string;
  name: string;
  sort_name: string;
  added_at: number;
}

export interface PhotoRow {
  id: number;
  library_id: number;
  album_id: number;
  path: string;
  size: number;
  mtime: number;
  name: string;
  sort_name: string;
  format: string;
  /** Size as shown, after any rotation. */
  width: number | null;
  height: number | null;
  /** EXIF orientation 1-8, applied by the server when it makes thumbnails. */
  orientation: number;
  taken_at: number | null;
  /** When it was taken, or else when the file last changed: what photos are sorted by. */
  shot_at: number;
  camera: string | null;
  /** Camera RAW files: where the JPEG preview the camera embedded sits in the file. */
  preview_offset: number | null;
  preview_length: number | null;
  added_at: number;
}

/** A 3D model file. Its folder is an album, as with photos. */
export interface ModelRow {
  id: number;
  library_id: number;
  album_id: number;
  path: string;
  size: number;
  mtime: number;
  name: string;
  sort_name: string;
  /** The file extension, lower case: glb, obj, blend… */
  format: string;
  /** When the file last changed, in seconds: what All Models is sorted by. */
  changed_at: number;
  added_at: number;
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
  audio_languages?: string; // JSON array of distinct audio language codes
  hdr?: number;
  has_subs?: number;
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
  last_seen INTEGER NOT NULL,
  device TEXT,
  can_manage INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS libraries (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('movies','shows','photos','models')),
  paths TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_scan_at INTEGER,
  whole_computer INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS storage_mounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  path_key TEXT NOT NULL UNIQUE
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
  audio_languages TEXT NOT NULL DEFAULT '[]',
  hdr INTEGER NOT NULL DEFAULT 0,
  has_subs INTEGER NOT NULL DEFAULT 0,
  UNIQUE (library_id, path)
);
CREATE INDEX IF NOT EXISTS items_added ON items(added_at DESC);
CREATE INDEX IF NOT EXISTS items_library ON items(library_id, sort_title);
CREATE INDEX IF NOT EXISTS items_library_sort ON items(library_id, series_id, sort_title, id);
CREATE INDEX IF NOT EXISTS items_lib_added ON items(library_id, added_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS items_series_added ON items(library_id, added_at DESC, series_id);
CREATE INDEX IF NOT EXISTS items_series_stats ON items(series_id, season, episode, added_at);
CREATE INDEX IF NOT EXISTS items_search ON items(kind, sort_title, id, title, series_id, season, episode, library_id);
CREATE TABLE IF NOT EXISTS progress (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  position REAL NOT NULL DEFAULT 0,
  watched INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  change_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX IF NOT EXISTS progress_recent ON progress(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS progress_item ON progress(item_id);
CREATE TABLE IF NOT EXISTS albums (
  id INTEGER PRIMARY KEY,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  root TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  UNIQUE (library_id, path)
);
CREATE INDEX IF NOT EXISTS albums_lib_sort ON albums(library_id, sort_name, id);
CREATE TABLE IF NOT EXISTS photos (
  id INTEGER PRIMARY KEY,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  format TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  orientation INTEGER NOT NULL DEFAULT 1,
  taken_at INTEGER,
  shot_at INTEGER NOT NULL,
  camera TEXT,
  preview_offset INTEGER,
  preview_length INTEGER,
  added_at INTEGER NOT NULL,
  UNIQUE (library_id, path)
);
CREATE INDEX IF NOT EXISTS photos_album ON photos(album_id, shot_at, sort_name, id);
CREATE INDEX IF NOT EXISTS photos_library ON photos(library_id, shot_at, sort_name, id);
CREATE INDEX IF NOT EXISTS photos_added ON photos(library_id, added_at DESC, shot_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY,
  library_id INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  album_id INTEGER NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  format TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  UNIQUE (library_id, path)
);
CREATE INDEX IF NOT EXISTS models_album ON models(album_id, sort_name, id);
CREATE INDEX IF NOT EXISTS models_album_changed ON models(album_id, changed_at DESC, sort_name DESC, id DESC);
CREATE INDEX IF NOT EXISTS models_album_cover ON models(album_id, size DESC, changed_at DESC, sort_name DESC, id DESC, format);
CREATE INDEX IF NOT EXISTS models_library ON models(library_id, changed_at, sort_name, id);
CREATE INDEX IF NOT EXISTS models_library_name ON models(library_id, sort_name, id);
CREATE INDEX IF NOT EXISTS models_library_size ON models(library_id, size DESC, sort_name DESC, id DESC);
CREATE INDEX IF NOT EXISTS models_added ON models(library_id, added_at DESC, changed_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  paired_at INTEGER,
  device TEXT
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
`;

export const SCHEMA_VERSION = 6;

const HDR_TRANSFERS_DB = new Set(['smpte2084', 'arib-std-b67']);

/** Compute denormalized item summary fields from stored probe_json and external_subs. */
export function summarizeItemColumns(probeJson: string | null | undefined, externalSubs: string | null | undefined): {
  audio_languages: string;
  hdr: number;
  has_subs: number;
} {
  let streams: Array<{
    codec_type?: string;
    color_transfer?: string;
    disposition?: { attached_pic?: number };
    tags?: { language?: string };
  }> = [];
  if (probeJson) {
    try {
      const parsed = JSON.parse(probeJson) as { streams?: typeof streams };
      if (Array.isArray(parsed?.streams)) streams = parsed.streams;
    } catch {}
  }
  let extCount = 0;
  if (externalSubs && externalSubs !== '[]') {
    try {
      const parsed = JSON.parse(externalSubs);
      if (Array.isArray(parsed)) extCount = parsed.length;
    } catch {}
  }
  const langs: string[] = [];
  const seenLangs = new Set<string>();
  let hdr = 0;
  let hasSubStream = false;
  let sawPrimaryVideo = false;
  for (const s of streams) {
    if (s.codec_type === 'audio') {
      const lang = s.tags?.language;
      if (lang && !seenLangs.has(lang)) {
        seenLangs.add(lang);
        langs.push(lang);
      }
    } else if (s.codec_type === 'video' && !sawPrimaryVideo && !s.disposition?.attached_pic) {
      sawPrimaryVideo = true;
      if (s.color_transfer && HDR_TRANSFERS_DB.has(s.color_transfer.toLowerCase())) hdr = 1;
    } else if (s.codec_type === 'subtitle') {
      hasSubStream = true;
    }
  }
  return {
    audio_languages: langs.length ? JSON.stringify(langs) : '[]',
    hdr,
    has_subs: hasSubStream || extCount > 0 ? 1 : 0,
  };
}

export interface Migration {
  version: number;
  /**
   * Run with foreign keys off, for a migration that rebuilds a table others point to. Dropping `libraries` with
   * them on would delete every item, series and progress row through ON DELETE CASCADE.
   */
  foreignKeysOff?: boolean;
  up(db: DatabaseSync): void;
  /** Runs once every migration is saved, for what has to happen outside the database. Must not throw. */
  after?(db: DatabaseSync, file: string): void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      // Sessions are paired devices; older databases lack the device name.
      const sessionCols = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
      if (!sessionCols.some((c) => c.name === 'device')) {
        db.exec('ALTER TABLE sessions ADD COLUMN device TEXT');
      }
    },
  },
  {
    version: 2,
    up(db) {
      const progressCols = db.prepare('PRAGMA table_info(progress)').all() as { name: string }[];
      if (!progressCols.some((c) => c.name === 'change_seq')) {
        db.exec('ALTER TABLE progress ADD COLUMN change_seq INTEGER NOT NULL DEFAULT 0');
        // Backfill monotonic sequence numbers for existing watch rows in chronological order.
        const rows = db
          .prepare('SELECT user_id, item_id FROM progress ORDER BY updated_at ASC, item_id ASC')
          .all() as { user_id: number; item_id: number }[];
        const upd = db.prepare('UPDATE progress SET change_seq = ? WHERE user_id = ? AND item_id = ?');
        rows.forEach((r, i) => upd.run(i + 1, r.user_id, r.item_id));
      }
      db.exec('CREATE INDEX IF NOT EXISTS progress_seq ON progress(user_id, change_seq)');
      db.exec(`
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
      `);
    },
  },
  {
    version: 3,
    foreignKeysOff: true,
    up(db) {
      // Photos libraries: SQLite can't change a CHECK constraint, so the libraries table is rebuilt.
      // albums and photos were created by SCHEMA, which runs before migrations.
      db.exec(`
        CREATE TABLE libraries_v3 (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('movies','shows','photos')),
          paths TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_scan_at INTEGER,
          whole_computer INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO libraries_v3 (id, name, type, paths, created_at, last_scan_at)
          SELECT id, name, type, paths, created_at, last_scan_at FROM libraries;
        DROP TABLE libraries;
        ALTER TABLE libraries_v3 RENAME TO libraries;
      `);
    },
  },
  {
    version: 4,
    foreignKeysOff: true,
    up(db) {
      // 3D model libraries: the libraries table is rebuilt again for its CHECK. The models table comes from SCHEMA.
      db.exec(`
        CREATE TABLE libraries_v4 (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('movies','shows','photos','models')),
          paths TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_scan_at INTEGER,
          whole_computer INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO libraries_v4 (id, name, type, paths, created_at, last_scan_at, whole_computer)
          SELECT id, name, type, paths, created_at, last_scan_at, whole_computer FROM libraries;
        DROP TABLE libraries;
        ALTER TABLE libraries_v4 RENAME TO libraries;
      `);
    },
  },
  {
    version: 5,
    up(db) {
      const itemCols = new Set((db.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map((c) => c.name));
      if (!itemCols.has('audio_languages')) {
        db.exec("ALTER TABLE items ADD COLUMN audio_languages TEXT NOT NULL DEFAULT '[]'");
      }
      if (!itemCols.has('hdr')) {
        db.exec('ALTER TABLE items ADD COLUMN hdr INTEGER NOT NULL DEFAULT 0');
      }
      if (!itemCols.has('has_subs')) {
        db.exec('ALTER TABLE items ADD COLUMN has_subs INTEGER NOT NULL DEFAULT 0');
      }
      const rows = db.prepare('SELECT id, probe_json, external_subs FROM items').all() as {
        id: number; probe_json: string | null; external_subs: string;
      }[];
      const upd = db.prepare('UPDATE items SET audio_languages = ?, hdr = ?, has_subs = ? WHERE id = ?');
      for (const r of rows) {
        const s = summarizeItemColumns(r.probe_json, r.external_subs);
        upd.run(s.audio_languages, s.hdr, s.has_subs, r.id);
      }
      db.exec(`
        DROP INDEX IF EXISTS photos_added;
        CREATE INDEX photos_added ON photos(library_id, added_at DESC, shot_at DESC, id DESC);
        DROP INDEX IF EXISTS models_added;
        CREATE INDEX models_added ON models(library_id, added_at DESC, changed_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS items_lib_added ON items(library_id, added_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS albums_lib_sort ON albums(library_id, sort_name, id);
        CREATE INDEX IF NOT EXISTS models_album_changed ON models(album_id, changed_at DESC, sort_name DESC, id DESC);
        CREATE INDEX IF NOT EXISTS items_kind_sort ON items(kind, sort_title, id);
      `);
    },
  },
  {
    version: 6,
    up(db) {
      // Paired devices watch; managing the server is allowed for each one (src/routes/access.ts).
      const cols = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'can_manage')) {
        db.exec('ALTER TABLE sessions ADD COLUMN can_manage INTEGER NOT NULL DEFAULT 0');
      }
      // Keep a hash of each device's token instead of the token (tokenKey in src/auth.ts). Devices stay paired.
      // Emptying the table first, with secure_delete, leaves no token behind in the file's unused space.
      const rows = db.prepare('SELECT rowid AS id, token, user_id, created_at, last_seen, device FROM sessions').all() as {
        id: number; token: string; user_id: number; created_at: number; last_seen: number; device: string | null;
      }[];
      db.exec('PRAGMA secure_delete = ON; DELETE FROM sessions; PRAGMA secure_delete = OFF;');
      const add = db.prepare('INSERT INTO sessions (rowid, token, user_id, created_at, last_seen, device) VALUES (?, ?, ?, ?, ?, ?)');
      for (const r of rows) {
        add.run(r.id, createHash('sha256').update(r.token).digest('hex'), r.user_id, r.created_at, r.last_seen, r.device);
      }
    },
    after(db, file) {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // The log still has the tokens.
      } catch {
        // It is emptied when the database closes.
      }
      if (!forgetBackupSessions(file)) {
        console.warn('Rubicon could not remove device sign-ins from an old database backup in its data folder. Delete the library.db.bak files there if you no longer need them.');
      }
    },
  },
];

/**
 * Removes paired devices from the snapshots taken before version 6, which hold tokens that still work. Everything
 * else in them stays. After going back to one, devices have to be paired again.
 */
function forgetBackupSessions(file: string): boolean {
  if (file === ':memory:') return true;
  const prefix = `${path.basename(file)}.bak-v`;
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(file));
  } catch {
    return false;
  }
  let ok = true;
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^\d+-\d+$/.test(name.slice(prefix.length))) continue;
    if (Number.parseInt(name.slice(prefix.length), 10) >= 6) continue;
    const backup = path.join(path.dirname(file), name);
    try {
      const db = new DatabaseSync(backup);
      try {
        // secure_delete overwrites the rows; VACUUM drops what earlier removals left in unused pages.
        db.exec('PRAGMA secure_delete = ON; DELETE FROM sessions; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        db.close();
      }
      keepPrivate(backup);
    } catch {
      ok = false;
    }
  }
  return ok;
}

/** Lets only the account that runs the server read `file`. Windows keeps the data folder in the user's own profile. */
function keepPrivate(file: string) {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Another account owns it, or the file system has no permissions.
  }
}

export function openDb(file: string, migrations: readonly Migration[] = MIGRATIONS): DatabaseSync {
  const existed = file !== ':memory:' && fs.existsSync(file) && fs.statSync(file).size > 0;
  if (file !== ':memory:') {
    // SQLite gives its -wal and -shm files the same permissions as the database.
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    for (const f of [file, `${file}-wal`, `${file}-shm`]) if (fs.existsSync(f)) keepPrivate(f);
  }
  const db = new DatabaseSync(file);
  try {
    initializeDb(db, file, existed, migrations);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function initializeDb(db: DatabaseSync, file: string, existed: boolean, migrations: readonly Migration[]) {
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32000; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
  );
  const currentVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const targetVersion = migrations.length ? migrations[migrations.length - 1].version : 0;

  if (!existed) {
    db.exec(SCHEMA);
    db.exec('CREATE INDEX IF NOT EXISTS progress_seq ON progress(user_id, change_seq)');
    // Fresh databases already have sessions.device and progress.change_seq, so ensure sessions has device too.
    const sessionCols = db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[];
    if (!sessionCols.some((c) => c.name === 'device')) db.exec('ALTER TABLE sessions ADD COLUMN device TEXT');
    db.exec(`PRAGMA user_version = ${targetVersion}`);
    return;
  }

  db.exec(SCHEMA);
  if (currentVersion < targetVersion) {
    // Snapshot the existing database before applying schema migrations so a failure never loses state.
    if (file !== ':memory:') {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Best-effort checkpoint; copy still captures committed pages.
      }
      const backup = `${file}.bak-v${currentVersion}-${Date.now()}`;
      fs.copyFileSync(file, backup);
      keepPrivate(backup);
    }
    for (const m of migrations) {
      if (m.version <= currentVersion) continue;
      // The pragma does nothing inside a transaction, so it is set around it.
      if (m.foreignKeysOff) db.exec('PRAGMA foreign_keys = OFF');
      try {
        // Only links this migration breaks count: an old database may already hold a few.
        const before = m.foreignKeysOff ? brokenLinks(db) : null;
        tx(db, () => {
          m.up(db);
          if (before && [...brokenLinks(db)].some((link) => !before.has(link))) {
            throw new Error(`Database migration ${m.version} would break links between tables.`);
          }
          db.exec(`PRAGMA user_version = ${m.version}`);
        });
      } finally {
        if (m.foreignKeysOff) db.exec('PRAGMA foreign_keys = ON');
      }
    }
    for (const m of migrations) if (m.version > currentVersion) m.after?.(db, file);
  }
}

function brokenLinks(db: DatabaseSync) {
  const rows = db.prepare('PRAGMA foreign_key_check').all() as { table: string; rowid: number | null; parent: string }[];
  return new Set(rows.map((r) => `${r.table}:${r.rowid}:${r.parent}`));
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
