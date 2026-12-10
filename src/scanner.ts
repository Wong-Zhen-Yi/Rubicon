import fs from 'node:fs';
import path from 'node:path';
import { primaryVideoStream, type CatalogStore, type ExternalSubtitle, type LibraryInfo } from './catalog.ts';
import { now, type LibraryType } from './db.ts';
import type { FFmpeg, ProbeResult } from './ffmpeg.ts';
import {
  IMAGE_EXTENSIONS, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS,
  parseEpisodeName, parseMovieName, parseSeasonFolder, parseTitleAndYear, sortTitle, stripExt, subtitleLanguage, cleanTitle,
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
  subtitles: ExternalSubtitle[];
  images: Map<string, string>;
  seriesPoster: string | null;
}

export class Scanner {
  status: ScanStatus = blankStatus();
  private queue: number[] = [];
  private catalog: CatalogStore;
  private ff: FFmpeg;
  /** Called each time the queue empties, so new titles can be translated. */
  onIdle: (() => void) | null = null;

  constructor(catalog: CatalogStore, ff: FFmpeg) {
    this.catalog = catalog;
    this.ff = ff;
  }

  /** Queue libraries for scanning; returns immediately. */
  enqueue(libraryIds: number[]) {
    for (const id of libraryIds) if (!this.queue.includes(id) && this.status.libraryId !== id) this.queue.push(id);
    // An empty queue (startup or Scan all with no libraries) must not invent a finished scan.
    if (!this.status.running && this.queue.length) void this.drain();
  }

  enqueueAll() {
    this.enqueue(this.catalog.listLibraryIds());
  }

  /** Resolves when the queue is empty. Mostly for tests. */
  async idle() {
    while (this.status.running) await new Promise((r) => setTimeout(r, 50));
  }

  private async drain() {
    this.status = { ...blankStatus(), running: true, startedAt: now() };
    while (this.queue.length) {
      const id = this.queue.shift()!;
      const lib = this.catalog.getLibrary(id);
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
    this.onIdle?.();
  }

  private async scanLibrary(lib: LibraryInfo) {
    const roots = lib.paths;
    const found: FoundFile[] = [];
    const unreadableDirs: string[] = [];
    const seen = new Set<string>();
    const seriesPoster = lib.type === 'shows' ? undefined : null;
    for (const root of roots) {
      try {
        if (!fs.statSync(root).isDirectory()) throw new Error('not a folder');
      } catch (err) {
        // An unplugged drive or offline share must not wipe the library, so skip removal for it.
        this.status.errors.push(`${root}: ${(err as Error).message}`);
        unreadableDirs.push(root);
        continue;
      }
      await walk(root, root, found, this.status.errors, unreadableDirs, seen, seriesPoster);
    }
    this.status.found += found.length;

    const existing = this.catalog.listLibraryFiles(lib.id);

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

    // A folder edit during the scan needs another pass before any entries are removed.
    const current = this.catalog.getLibrary(lib.id);
    if (!current) return;
    if (current.paths.length !== roots.length || current.paths.some((root, i) => root !== roots[i])) {
      this.queue.push(lib.id);
      return;
    }

    const removeIds: number[] = [];
    for (const [file, row] of existing) {
      if (!roots.length || seen.has(file)) continue;
      if (unreadableDirs.some((dir) => isInside(dir, file))) continue;
      removeIds.push(row.id);
    }
    this.catalog.finalizeLibraryScan(lib.id, removeIds);
    this.status.removed += removeIds.length;
  }

  private upsert(lib: LibraryInfo, f: FoundFile, probe: ProbeResult, existingId: number | undefined) {
    const video = primaryVideoStream(probe.streams);
    const audio = probe.streams.find((s) => s.codec_type === 'audio');
    const meta = describe(lib.type, f);
    this.catalog.upsertScannedItem(
      {
        libraryId: lib.id,
        seriesId: this.seriesFor(lib, meta, f.seriesPoster),
        kind: meta.kind,
        path: f.file,
        size: f.size,
        mtime: f.mtime,
        title: meta.title,
        sortTitle: itemSortTitle(meta, f),
        year: meta.year,
        season: meta.season,
        episode: meta.episode,
        duration: Number(probe.format.duration) || null,
        container: path.extname(f.file).slice(1).toLowerCase(),
        videoCodec: video?.codec_name ?? null,
        audioCodec: audio?.codec_name ?? null,
        width: video?.width ?? null,
        height: video?.height ?? null,
        bitrate: Number(probe.format.bit_rate) || null,
        probeStreams: probe.streams,
        formatName: probe.format.format_name,
        externalSubs: f.subtitles,
        posterPath: findPoster(f, lib.type),
      },
      existingId,
    );
  }

  /** Cheap refresh for unchanged media: names, folders and sidecar files, without re-probing. */
  private refreshSidecars(id: number, f: FoundFile, lib: LibraryInfo) {
    const meta = describe(lib.type, f);
    this.catalog.refreshItemSidecars(id, {
      seriesId: this.seriesFor(lib, meta, f.seriesPoster),
      title: meta.title,
      sortTitle: itemSortTitle(meta, f),
      year: meta.year,
      season: meta.season,
      episode: meta.episode,
      externalSubs: f.subtitles,
      posterPath: findPoster(f, lib.type),
    });
  }

  private seriesFor(lib: LibraryInfo, meta: Described, poster: string | null): number | null {
    if (meta.kind !== 'episode') return null;
    return this.catalog.ensureSeries(lib.id, meta.series!, sortTitle(meta.series!), meta.seriesYear, meta.seriesFolder, poster);
  }
}

/** Episodes sort by file name within a season; movies by title. */
function itemSortTitle(meta: Described, f: FoundFile) {
  return meta.kind === 'episode' ? sortTitle(path.basename(f.file)) : sortTitle(meta.title);
}

function blankStatus(): ScanStatus {
  return { running: false, libraryId: null, libraryName: null, found: 0, processed: 0, added: 0, removed: 0, errors: [], startedAt: null, finishedAt: null };
}

async function walk(
  root: string, dir: string, out: FoundFile[], errors: string[], unreadableDirs: string[], seen: Set<string>,
  seriesPoster: string | null | undefined,
) {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    errors.push(`${dir}: ${(err as Error).message}`);
    unreadableDirs.push(dir);
    return;
  }
  const names = entries.map((e) => e.name);
  const images = new Map<string, string>();
  for (const name of names) {
    const lower = name.toLowerCase();
    if (IMAGE_EXTENSIONS.includes(path.extname(lower))) images.set(lower, name);
  }
  // In a shows library, the first folder below the root supplies the poster for all its episodes.
  if (dir !== root && seriesPoster === undefined) seriesPoster = findImage(dir, ['poster', 'folder', 'cover', 'show'], images);
  const subtitlesByVideo = new Map<string, ExternalSubtitle[]>();
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
      await walk(root, full, out, errors, unreadableDirs, seen, seriesPoster);
    } else if (e.isFile() || e.isSymbolicLink()) {
      if (!VIDEO_EXTENSIONS.has(path.extname(e.name).toLowerCase())) continue;
      if (/(^|[-._\s])sample$/i.test(stripExt(e.name))) continue;
      try {
        const st = await fs.promises.stat(full);
        if (!st.isFile()) continue;
        const base = stripExt(e.name);
        const subtitles = subtitlesByVideo.get(base) ?? [];
        subtitlesByVideo.set(base, subtitles);
        out.push({
          root, file: full, size: st.size, mtime: Math.floor(st.mtimeMs), subtitles, images, seriesPoster: seriesPoster ?? null,
        });
      } catch (err) {
        errors.push(`${full}: ${(err as Error).message}`);
        // A temporary stat failure should not delete the item and its playback progress.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') seen.add(full);
      }
    }
  }
  if (subtitlesByVideo.size) assignSubtitles(dir, names, subtitlesByVideo);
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
      const fromDir = parseTitleAndYear(parent);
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
    const parsed = parseTitleAndYear(dirs[0]);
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

function assignSubtitles(dir: string, names: string[], subtitlesByVideo: Map<string, ExternalSubtitle[]>) {
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!SUBTITLE_EXTENSIONS.has(ext) || ext === '.sub') continue;
    let base: string | undefined;
    for (const separator of name.matchAll(/[._\s-]/g)) {
      const prefix = name.slice(0, separator.index);
      if (subtitlesByVideo.has(prefix)) base = prefix;
    }
    if (base === undefined) continue;
    const { lang, forced } = subtitleLanguage(base, name);
    subtitlesByVideo.get(base)!.push({ path: path.join(dir, name), lang, forced, format: ext.slice(1) });
  }
}

function findPoster(f: FoundFile, type: LibraryType): string | null {
  const dir = path.dirname(f.file);
  const base = stripExt(path.basename(f.file));
  const bases = [base, `${base}-poster`, `${base}-thumb`];
  // Generic folder art only belongs to the movie when it has its own folder.
  if (type === 'movies' && path.resolve(dir) !== path.resolve(f.root)) bases.push('poster', 'folder', 'cover', 'movie');
  return findImage(dir, bases, f.images);
}

function findImage(dir: string, bases: string[], images: Map<string, string>): string | null {
  for (const b of bases) {
    for (const ext of IMAGE_EXTENSIONS) {
      const hit = images.get((b + ext).toLowerCase());
      if (hit) return path.join(dir, hit);
    }
  }
  return null;
}

export function isInside(root: string, file: string) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
