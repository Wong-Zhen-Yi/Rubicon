import { createHash } from 'node:crypto';
import { realpath, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http.ts';
import { folderKey, insideFolder, type Locks } from './lock.ts';
import { describeVideo, sortTitle, VIDEO_EXTENSIONS } from './parse.ts';

export type Kind = 'movie' | 'tv';
type Library = { id: number; name: string; kind: Kind; root: string };
export type Item = {
  id: number; library: number; kind: Kind; file: string; root: string; modified: number; size: number;
  title: string; year: number | null; series: string | null; show: string | null; season: number | null;
  episode: number | null; position: number; duration: number; watched: number; updated: number;
};
type Found = Omit<Item, 'id' | 'library' | 'kind' | 'root' | 'position' | 'duration' | 'watched' | 'updated'>;

function notFound(): never {
  throw new HttpError(404, 'This title is unavailable.');
}

export function itemView(item: Item) {
  return {
    id: item.id, kind: item.kind, title: item.title, year: item.year, series: item.series,
    show: item.show, season: item.season, episode: item.episode, position: item.position,
    duration: item.duration, watched: Boolean(item.watched),
  };
}

export function orderEpisodes(a: Item, b: Item) {
  return (a.season ?? 1) - (b.season ?? 1) || (a.episode ?? Infinity) - (b.episode ?? Infinity)
    || a.title.localeCompare(b.title, undefined, { numeric: true });
}

const selectItems = [
  'SELECT i.*, l.kind, l.root, coalesce(p.position,0) AS position, coalesce(p.duration,0) AS duration,',
  'coalesce(p.watched,0) AS watched, coalesce(p.updated,0) AS updated',
  'FROM items i JOIN libraries l ON i.library=l.id LEFT JOIN progress p ON p.item=i.id',
].join(' ');

export class Catalog {
  private db: DatabaseSync;
  private locks: Locks;
  private dataDir: string;
  private scanning = new Set<number>();

  constructor(db: DatabaseSync, locks: Locks, dataDir: string) {
    this.db = db;
    this.locks = locks;
    this.dataDir = dataDir;
    db.exec(`
      CREATE TABLE IF NOT EXISTS libraries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL,
        root TEXT NOT NULL, root_key TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, library INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
        file TEXT NOT NULL, modified REAL NOT NULL, size INTEGER NOT NULL, title TEXT NOT NULL, year INTEGER,
        series TEXT, show TEXT, season INTEGER, episode INTEGER, UNIQUE(library, file)
      );
      CREATE INDEX IF NOT EXISTS items_series ON items(series);
      CREATE TABLE IF NOT EXISTS progress (
        item INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        position REAL NOT NULL, duration REAL NOT NULL, watched INTEGER NOT NULL, updated INTEGER NOT NULL
      );
    `);
  }

  libraries() {
    return (this.db.prepare('SELECT id, name, kind, root FROM libraries ORDER BY id').all() as Library[])
      .filter((lib) => !this.locks.hiddenLibrary(lib.id) && !this.locks.hidden(lib.root));
  }

  async add(name: string, kind: Kind, dir: string) {
    if (!path.isAbsolute(dir) || !name.trim() || name.length > 100 || dir.length > 4096) {
      throw new HttpError(400, 'Enter a library name and an absolute folder path.');
    }
    const root = await realpath(dir).catch(() => '');
    if (!root || !(await stat(root).catch(() => null))?.isDirectory() || this.locks.isRootFolder(root)) {
      throw new HttpError(400, 'Choose an accessible folder on the server.');
    }
    const key = folderKey(root);
    const dataKey = folderKey(this.dataDir);
    if (insideFolder(dataKey, key) || insideFolder(key, dataKey) || this.locks.hidden(root)) {
      throw new HttpError(400, 'Choose a different folder on the server.');
    }
    const existing = this.db.prepare('SELECT root_key FROM libraries').all() as { root_key: string }[];
    if (existing.some(({ root_key }) => insideFolder(root_key, key) || insideFolder(key, root_key))) {
      throw new HttpError(409, 'A library already covers part of that folder.');
    }
    return Number(this.db.prepare('INSERT INTO libraries(name,kind,root,root_key) VALUES (?,?,?,?)')
      .run(name.trim(), kind, root, key).lastInsertRowid);
  }

  library(id: number) {
    const lib = this.libraries().find((row) => row.id === id);
    if (!lib) throw new HttpError(404, 'This library is unavailable.');
    return lib;
  }

  remove(id: number) {
    this.library(id);
    if (this.scanning.has(id)) throw new HttpError(409, 'Wait for the scan to finish.');
    this.db.prepare('DELETE FROM libraries WHERE id=?').run(id);
    this.locks.removeLibrary(id);
  }

  async scan(id: number, allowEmpty: boolean) {
    const lib = this.library(id);
    if (this.scanning.has(id)) throw new HttpError(409, 'This library is already scanning.');
    this.scanning.add(id);
    try {
      let found: Found[];
      try {
        if (await realpath(lib.root) !== lib.root) throw new Error();
        const before = await stat(lib.root);
        found = await scanFolder(lib, (file) => this.locks.hidden(file));
        const after = await stat(lib.root);
        if (before.dev !== after.dev || before.ino !== after.ino) throw new Error();
      } catch {
        throw new HttpError(409, 'The scan could not read every folder. Check the drive and try again.');
      }
      const previous = this.db.prepare('SELECT id,file FROM items WHERE library=?').all(id) as { id: number; file: string }[];
      if (!found.length && previous.some(({ file }) => !this.locks.hidden(file)) && !allowEmpty) {
        throw new HttpError(409, 'No videos were found. Confirm before clearing this library.', 'SCAN_EMPTY');
      }
      const next = new Set(found.map(({ file }) => file));
      const upsert = this.db.prepare(`
        INSERT INTO items(library,file,modified,size,title,year,series,show,season,episode)
        VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(library,file) DO UPDATE SET modified=excluded.modified, size=excluded.size, title=excluded.title,
          year=excluded.year, series=excluded.series, show=excluded.show, season=excluded.season, episode=excluded.episode
      `);
      const remove = this.db.prepare('DELETE FROM items WHERE id=?');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const f of found) upsert.run(id, f.file, f.modified, f.size, f.title, f.year, f.series, f.show, f.season, f.episode);
        for (const row of previous) if (!next.has(row.file) && !this.locks.hidden(row.file)) remove.run(row.id);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      this.scanning.delete(id);
    }
  }

  private visible(item: Item) {
    return !this.locks.hiddenLibrary(item.library) && !this.locks.hidden(item.file);
  }

  item(id: number) {
    const item = this.db.prepare(selectItems + ' WHERE i.id=?').get(id) as Item | undefined;
    return item && this.visible(item) ? item : notFound();
  }

  series(id: string) {
    const episodes = (this.db.prepare(selectItems + ' WHERE i.series=?').all(id) as Item[])
      .filter((item) => this.visible(item)).sort(orderEpisodes);
    if (!episodes.length) notFound();
    return episodes;
  }

  browse(kind: Kind | null, search: string, offset: number) {
    const items = (kind
      ? this.db.prepare(selectItems + ' WHERE l.kind=?').all(kind)
      : this.db.prepare(selectItems).all()) as Item[];
    const query = search.toLowerCase().trim();
    const visible = items.filter((item) => this.visible(item));
    const shows = new Map<string, Item>();
    const matches: Item[] = [];
    for (const item of visible) {
      if (query && ![item.title, item.show, item.year].some((part) => String(part ?? '').toLowerCase().includes(query))) continue;
      if (item.series) {
        const first = shows.get(item.series);
        if (!first || orderEpisodes(item, first) < 0) shows.set(item.series, item);
      } else matches.push(item);
    }
    const titles = [...matches, ...shows.values()].sort((a, b) => sortTitle(a.show ?? a.title).localeCompare(sortTitle(b.show ?? b.title)));
    const resume = kind || query || offset ? [] : visible.filter((item) => item.position >= 2 && !item.watched)
      .sort((a, b) => b.updated - a.updated).slice(0, 12).map(itemView);
    return { items: titles.slice(offset, offset + 60).map(itemView), more: titles.length > offset + 60, resume };
  }

  progress(item: Item, position: number, duration: number, finished: boolean) {
    if (position < 0 || duration <= 0 || duration > 604800) throw new HttpError(400, 'Invalid playback position.');
    const watched = finished || position / duration >= 0.93;
    this.saveProgress(item.id, watched ? 0 : Math.min(position, duration), duration, watched);
  }

  mark(item: Item, watched: boolean) {
    this.saveProgress(item.id, 0, item.duration, watched);
  }

  private saveProgress(id: number, position: number, duration: number, watched: boolean) {
    this.db.prepare(`
      INSERT INTO progress(item,position,duration,watched,updated) VALUES (?,?,?,?,?)
      ON CONFLICT(item) DO UPDATE SET position=excluded.position, duration=excluded.duration,
        watched=excluded.watched, updated=excluded.updated
    `).run(id, position, duration, Number(watched), Date.now());
  }
}

async function scanFolder(lib: Library, hidden: (file: string) => boolean) {
  const found: Found[] = [];
  const pending = [lib.root];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const file = path.join(dir, entry.name);
      if (hidden(file)) continue;
      if (entry.isDirectory()) {
        if (await realpath(file) === file) pending.push(file);
        continue;
      }
      if (!entry.isFile() || !VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      const st = await stat(file);
      const { group, ...fields } = describeVideo(lib.kind, lib.root, file);
      const series = group === null ? null : createHash('sha256')
        .update(String(lib.id) + '|' + group).digest('hex').slice(0, 24);
      found.push({ file, modified: st.mtimeMs, size: st.size, ...fields, series });
    }
  }
  return found;
}

/** Recheck media at read time in case a folder or file was replaced after a scan. */
export async function localFile(file: string) {
  const real = await realpath(file).catch(() => '');
  if (!real || real !== file || !(await stat(real).catch(() => null))?.isFile()) notFound();
  return real;
}
