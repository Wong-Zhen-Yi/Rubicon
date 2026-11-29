import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { now, tx, type ItemRow, type LibraryRow, type LibraryType } from './db.ts';
import type { FFmpeg, ProbeResult } from './ffmpeg.ts';
import {
  IMAGE_EXTENSIONS, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS,
  parseEpisodeName, parseMovieName, parseSeasonFolder, sortTitle, stripExt, subtitleLanguage, cleanTitle,
} from './parse.ts';

const SKIP_DIRS = new Set(['@eadir', '$recycle.bin', 'system volume information', 'lost+found', '.trash', '#recycle', 'sample', 'samples']);

export interface ScanStatus {
  running: boolean;
  libraryId: number | null;
  libraryName: string | null;
  found: number;
  processed: number;
  added: number;
  removed: number;
  errors: string[];
  startedAt: number | null;
  finishedAt: number | null;
}

interface FoundFile {
  root: string;
  file: string;
  size: number;
  mtime: number;
  siblings: string[]; // names in the same directory
}

export class Scanner {
  status: ScanStatus = blankStatus();
  private queue: number[] = [];
  private db: DatabaseSync;
  private ff: FFmpeg;

  constructor(db: DatabaseSync, ff: FFmpeg) {
    this.db = db;
    this.ff = ff;
  }

  /** Queue libraries for scanning; returns immediately. */
  enqueue(libraryIds: number[]) {
    for (const id of libraryIds) if (!this.queue.includes(id) && this.status.libraryId !== id) this.queue.push(id);
    if (!this.status.running) void this.drain();
  }

  enqueueAll() {
    const ids = (this.db.prepare('SELECT id FROM libraries').all() as { id: number }[]).map((r) => r.id);
    this.enqueue(ids);
  }

  /** Resolves when the queue is empty. Mostly for tests. */
  async idle() {
    while (this.status.running) await new Promise((r) => setTimeout(r, 50));
  }

  private async drain() {
    this.status = { ...blankStatus(), running: true, startedAt: now() };
    while (this.queue.length) {
      const id = this.queue.shift()!;
      const lib = this.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as LibraryRow | undefined;
      if (!lib) continue;
      this.status.libraryId = lib.id;
      this.status.libraryName = lib.name;
      try {
        await this.scanLibrary(lib);
      } catch (err) {
        this.status.errors.push(`${lib.name}: ${(err as Error).message}`);
      }
    }
    this.status.running = false;
    this.status.libraryId = null;
    this.status.finishedAt = now();
  }

  private async scanLibrary(lib: LibraryRow) {
    const roots = JSON.parse(lib.paths) as string[];
    const found: FoundFile[] = [];
    const reachableRoots: string[] = [];
    for (const root of roots) {
      try {
        if (!fs.statSync(root).isDirectory()) throw new Error('not a folder');
      } catch (err) {
        // An unplugged drive or offline share must not wipe the library, so skip removal for it.
        this.status.errors.push(`${root}: ${(err as Error).message}`);
        continue;
      }
      reachableRoots.push(root);
      await walk(root, root, found, this.status.errors);
    }
    this.status.found += found.length;

    const existing = new Map<string, Pick<ItemRow, 'id' | 'size' | 'mtime'>>();
    for (const row of this.db.prepare('SELECT id, path, size, mtime FROM items WHERE library_id = ?').all(lib.id) as any[]) {
      existing.set(row.path, row);
    }
    const seen = new Set<string>();

    // Probe a few files at once; ffprobe is mostly I/O bound.
    const work = found.slice();
    const worker = async () => {
      for (let f = work.shift(); f; f = work.shift()) {
        seen.add(f.file);
        const prev = existing.get(f.file);
        try {
          if (prev && prev.size === f.size && prev.mtime === f.mtime) {
            // Unchanged media, but subtitle or poster files beside it may have changed.
            this.refreshSidecars(prev.id, f, lib);
          } else {
            const probe = await this.ff.probe(f.file);
            this.upsert(lib, f, probe, prev?.id);
            if (!prev) this.status.added++;
          }
        } catch (err) {
          this.status.errors.push(`${f.file}: ${(err as Error).message}`);
        }
        this.status.processed++;
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));

    tx(this.db, () => {
      const del = this.db.prepare('DELETE FROM items WHERE id = ?');
      for (const [file, row] of existing) {
        if (seen.has(file)) continue;
        if (!reachableRoots.some((r) => isInside(r, file))) continue;
        del.run(row.id);
        this.status.removed++;
      }
      this.db.exec('DELETE FROM series WHERE id NOT IN (SELECT DISTINCT series_id FROM items WHERE series_id IS NOT NULL)');
      this.db.prepare('UPDATE libraries SET last_scan_at = ? WHERE id = ?').run(now(), lib.id);
    });
  }

  private upsert(lib: LibraryRow, f: FoundFile, probe: ProbeResult, existingId: number | undefined) {
    const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const audio = probe.streams.find((s) => s.codec_type === 'audio');
    const duration = Number(probe.format.duration) || null;
    const container = path.extname(f.file).slice(1).toLowerCase();
    const meta = describe(lib.type, f);
    const seriesId = meta.kind === 'episode' ? this.ensureSeries(lib.id, meta.series!, meta.seriesYear, meta.seriesFolder) : null;
    const values = {
      library_id: lib.id,
      series_id: seriesId,
      kind: meta.kind,
      path: f.file,
      size: f.size,
      mtime: f.mtime,
      title: meta.title,
      sort_title: meta.kind === 'episode' ? sortTitle(path.basename(f.file)) : sortTitle(meta.title),
      year: meta.year,
      season: meta.season,
      episode: meta.episode,
      duration,
      container,
      video_codec: video?.codec_name ?? null,
      audio_codec: audio?.codec_name ?? null,
      width: video?.width ?? null,
      height: video?.height ?? null,
      bitrate: Number(probe.format.bit_rate) || null,
      probe_json: JSON.stringify({ streams: probe.streams.map(slimStream), format: { format_name: probe.format.format_name } }),
      external_subs: JSON.stringify(findSubtitles(f)),
      poster_path: findPoster(f, lib.type),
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

  /** Cheap refresh for unchanged media: names, folders and sidecar files, without re-probing. */
  private refreshSidecars(id: number, f: FoundFile, lib: LibraryRow) {
    const meta = describe(lib.type, f);
    const seriesId = meta.kind === 'episode' ? this.ensureSeries(lib.id, meta.series!, meta.seriesYear, meta.seriesFolder) : null;
    this.db
      .prepare(
        `UPDATE items SET external_subs = ?, poster_path = ?, title = ?, year = ?, season = ?, episode = ?, series_id = ?,
           sort_title = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify(findSubtitles(f)), findPoster(f, lib.type), meta.title, meta.year, meta.season, meta.episode, seriesId,
        meta.kind === 'episode' ? sortTitle(path.basename(f.file)) : sortTitle(meta.title), id,
      );
  }

  private ensureSeries(libraryId: number, title: string, year: number | null, folder: string | null): number {
    const key = sortTitle(title);
    const row = this.db.prepare('SELECT id, poster_path FROM series WHERE library_id = ? AND sort_title = ?').get(libraryId, key) as
      | { id: number; poster_path: string | null }
      | undefined;
    const poster = folder ? findImage(folder, ['poster', 'folder', 'cover', 'show']) : null;
    if (row) {
      if (poster !== row.poster_path) this.db.prepare('UPDATE series SET poster_path = ? WHERE id = ?').run(poster, row.id);
      return row.id;
    }
    const r = this.db
      .prepare('INSERT INTO series (library_id, title, sort_title, year, folder, poster_path, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(libraryId, title, key, year, folder, poster, now());
    return Number(r.lastInsertRowid);
  }
}

function blankStatus(): ScanStatus {
  return { running: false, libraryId: null, libraryName: null, found: 0, processed: 0, added: 0, removed: 0, errors: [], startedAt: null, finishedAt: null };
}

async function walk(root: string, dir: string, out: FoundFile[], errors: string[]) {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    errors.push(`${dir}: ${(err as Error).message}`);
    return;
  }
  const names = entries.map((e) => e.name);
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
      await walk(root, full, out, errors);
    } else if (e.isFile() || e.isSymbolicLink()) {
      if (!VIDEO_EXTENSIONS.has(path.extname(e.name).toLowerCase())) continue;
      if (/(^|[-._\s])sample$/i.test(stripExt(e.name))) continue;
      try {
        const st = await fs.promises.stat(full);
        if (!st.isFile()) continue;
        out.push({ root, file: full, size: st.size, mtime: Math.floor(st.mtimeMs), siblings: names });
      } catch (err) {
        errors.push(`${full}: ${(err as Error).message}`);
      }
    }
  }
}

interface Described {
  kind: 'movie' | 'episode';
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  series: string | null;
  seriesYear: number | null;
  seriesFolder: string | null;
}

/** Work out what a file is from its name and the folders between it and the library root. */
export function describe(type: LibraryType, f: { root: string; file: string }): Described {
  const rel = path.relative(f.root, f.file);
  const dirs = rel.split(path.sep).slice(0, -1);
  const fileName = path.basename(f.file);

  if (type === 'movies') {
    let info = parseMovieName(fileName);
    // "Movies/Heat (1995)/heat.1080p.mkv": the folder name usually carries the clean title and year.
    const parent = dirs[dirs.length - 1];
    if (parent) {
      const fromDir = parseMovieName(parent);
      if (fromDir.year && (!info.year || info.year === fromDir.year)) info = fromDir;
    }
    return { kind: 'movie', title: info.title, year: info.year, season: null, episode: null, series: null, seriesYear: null, seriesFolder: null };
  }

  const ep = parseEpisodeName(fileName);
  let season = ep.season;
  let seriesName: string | null = null;
  let seriesYear: number | null = null;
  let seriesFolder: string | null = null;
  if (dirs.length > 0) {
    // Shows/<Series>/<Season N>/file  or  Shows/<Series>/file
    const parsed = parseMovieName(dirs[0]);
    seriesName = parsed.title;
    seriesYear = parsed.year;
    seriesFolder = path.join(f.root, dirs[0]);
    for (let i = dirs.length - 1; i >= 1 && season === null; i--) season = parseSeasonFolder(dirs[i]);
  } else {
    seriesName = ep.series;
    seriesYear = ep.year;
  }
  if (!seriesName) seriesName = cleanTitle(stripExt(fileName));
  if (season === null && ep.episode !== null) season = 1;

  let title = ep.episodeTitle ?? '';
  if (!title || sortTitle(title) === sortTitle(seriesName)) title = ep.episode !== null ? `Episode ${ep.episode}` : stripExt(fileName);
  return { kind: 'episode', title, year: seriesYear, season, episode: ep.episode, series: seriesName, seriesYear, seriesFolder };
}

function findSubtitles(f: FoundFile) {
  const base = stripExt(path.basename(f.file));
  const subs: { path: string; lang: string | null; forced: boolean; format: string }[] = [];
  for (const name of f.siblings) {
    const ext = path.extname(name).toLowerCase();
    if (!SUBTITLE_EXTENSIONS.has(ext) || ext === '.sub') continue;
    if (!name.startsWith(base)) continue;
    const { lang, forced } = subtitleLanguage(base, name);
    subs.push({ path: path.join(path.dirname(f.file), name), lang, forced, format: ext.slice(1) });
  }
  return subs;
}

function findPoster(f: FoundFile, type: LibraryType): string | null {
  const dir = path.dirname(f.file);
  const base = stripExt(path.basename(f.file));
  const own = findImage(dir, [base, `${base}-poster`, `${base}-thumb`]);
  if (own) return own;
  // Generic folder art only belongs to the movie when it has its own folder.
  if (type === 'movies' && path.resolve(dir) !== path.resolve(f.root)) return findImage(dir, ['poster', 'folder', 'cover', 'movie']);
  return null;
}

function findImage(dir: string, bases: string[]): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  for (const b of bases) {
    for (const ext of IMAGE_EXTENSIONS) {
      const hit = lower.get((b + ext).toLowerCase());
      if (hit) return path.join(dir, hit);
    }
  }
  return null;
}

function slimStream(s: ProbeResult['streams'][number]) {
  return {
    index: s.index,
    codec_type: s.codec_type,
    codec_name: s.codec_name,
    profile: s.profile,
    width: s.width,
    height: s.height,
    pix_fmt: s.pix_fmt,
    channels: s.channels,
    channel_layout: s.channel_layout,
    disposition: s.disposition ? { default: s.disposition.default, forced: s.disposition.forced, attached_pic: s.disposition.attached_pic } : undefined,
    tags: s.tags ? { language: s.tags.language, title: s.tags.title } : undefined,
  };
}

export function isInside(root: string, file: string) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
