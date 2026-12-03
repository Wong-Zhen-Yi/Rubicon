import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Auth } from './auth.ts';
import { HW_ACCELS, type Config, type ConfigStore } from './config.ts';
import { now, type ItemRow, type LibraryRow, type SeriesRow } from './db.ts';
import type { FFmpeg } from './ffmpeg.ts';
import { HttpError, type Ctx, type Router } from './http.ts';
import { mediaInfo, type MediaService } from './media.ts';
import { isLoopbackHost, networkAddresses } from './network.ts';
import { formatCode, type Pairing, type PairingCode } from './pairing.ts';
import { qrRows, qrSvg } from './qr.ts';
import type { Scanner } from './scanner.ts';

export interface Deps {
  db: DatabaseSync;
  auth: Auth;
  pairing: Pairing;
  /** The address the server listens on (config, or the override it was started with). */
  host: string;
  store: ConfigStore;
  ff: FFmpeg;
  scanner: Scanner;
  media: MediaService;
  onConfigChange: (cfg: Config) => void;
}

const SESSION_COOKIE = 'rubicon_session';
// Browsers cap cookies at 400 days; the server forgets a device after 90 days unused (auth.ts).
const DEVICE_COOKIE_AGE = 60 * 60 * 24 * 400;

type Progress = { p_position: number | null; p_watched: number | null; p_updated: number | null; series_title?: string };
type SummaryRow = Pick<ItemRow, 'id' | 'kind' | 'library_id' | 'series_id' | 'title' | 'year' | 'season' | 'episode' | 'duration' | 'height' | 'size' | 'added_at'> & Progress;
type ItemWithProgress = ItemRow & Progress;

const PROGRESS_JOIN = `
  LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
  LEFT JOIN series s ON s.id = i.series_id`;

/** Everything about one item, for its own page. */
const ITEM_SELECT = `
  SELECT i.*, p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title
  FROM items i ${PROGRESS_JOIN}`;

/** Just what a card needs. Lists skip the probe data, which is most of a row's size. */
const SUMMARY_SELECT = `
  SELECT i.id, i.kind, i.library_id, i.series_id, i.title, i.year, i.season, i.episode, i.duration, i.height, i.size, i.added_at,
         p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title
  FROM items i ${PROGRESS_JOIN}`;

const EPISODE_ORDER = 'ORDER BY i.season IS NULL, i.season, i.episode IS NULL, i.episode, i.sort_title';

/** When the item was last played or marked watched. Marking it unwatched clears this. */
const ITEM_LAST_WATCHED = 'CASE WHEN p.watched = 1 OR p.position > 0 THEN p.updated_at END';

type SeriesListRow = Pick<SeriesRow, 'id' | 'library_id' | 'title' | 'year'> & {
  episodes: number; watched: number | null; last_added: number; seasons: number; last_watched: number | null;
};

/**
 * One row per series with its episode counts; callers add WHERE, GROUP BY s.id and ORDER BY.
 * ORDER BY may name these aliases, except `watched`: inside an expression SQLite reads that as p.watched.
 */
const WATCHED_COUNT = 'SUM(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END)';
const SERIES_SELECT = `
  SELECT s.id, s.library_id, s.title, s.year, COUNT(i.id) AS episodes, ${WATCHED_COUNT} AS watched,
         COUNT(i.id) - ${WATCHED_COUNT} AS unwatched_count,
         MAX(i.added_at) AS last_added, COUNT(DISTINCT i.season) AS seasons, MAX(${ITEM_LAST_WATCHED}) AS last_watched
  FROM series s JOIN items i ON i.series_id = s.id
  LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?`;

/**
 * Library sort keys: the columns to sort by and their natural direction. `order=asc|desc` reverses it.
 * Items missing the value (no year, never watched) go last either way. `random` ignores `order`. The web client
 * mirrors these in app.js, with a seeded shuffle so a random order survives going back to the page.
 */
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

function orderBy(sorts: Record<string, SortSpec>, key: string | null, order: string | null, tiebreak: string) {
  const { cols, dir: natural } = key && Object.hasOwn(sorts, key) ? sorts[key] : sorts.title;
  const dir = order === 'asc' ? 'ASC' : order === 'desc' ? 'DESC' : natural;
  return `ORDER BY (${cols[0]}) IS NULL, ${cols.map((c) => `${c} ${dir}`).join(', ')}, ${tiebreak}`;
}

function itemSummary(r: SummaryRow) {
  return {
    id: r.id,
    kind: r.kind,
    libraryId: r.library_id,
    title: r.title,
    year: r.year,
    seriesId: r.series_id,
    seriesTitle: r.series_title ?? null,
    season: r.season,
    episode: r.episode,
    duration: r.duration,
    height: r.height,
    size: r.size,
    addedAt: r.added_at,
    image: `/api/items/${r.id}/image`,
    position: r.p_position ?? 0,
    watched: !!r.p_watched,
    lastWatchedAt: r.p_watched || r.p_position ? r.p_updated : null,
  };
}

function libraryOut(l: LibraryRow) {
  return { id: l.id, name: l.name, type: l.type, lastScanAt: l.last_scan_at, paths: JSON.parse(l.paths) };
}

function intParam(ctx: Ctx, key: string): number {
  const n = Number(ctx.params[key]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${key}.`);
  return n;
}

function sessionCookie(ctx: Ctx, token: string, maxAge: number) {
  // Behind an HTTPS reverse proxy, keep the browser from ever sending the cookie over plain HTTP.
  const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** Settings naming programs the server runs. Only the computer running it may change them (see PUT /api/settings). */
const LOCAL_ONLY_SETTINGS: (keyof Config)[] = ['ffmpegPath', 'ffprobePath'];

export function registerRoutes(r: Router, d: Deps) {
  const { db, auth, pairing, store, scanner, media } = d;

  // ---- Access: this computer is trusted; other devices pair by scanning a QR code ---------
  r.get('/api/me', (ctx) => ({
    local: ctx.local,
    device: ctx.device ? { id: ctx.device.id, name: ctx.device.name } : null,
  }));

  /** Only the computer running the server (or its tray app) can let new devices in. */
  function requireLocal(ctx: Ctx) {
    if (!ctx.local) throw new HttpError(403, 'New devices can only be paired from the computer running Rubicon.');
  }

  /** Starts pairing. The page showing the code polls GET for status. */
  r.post('/api/pair', (ctx) => {
    requireLocal(ctx);
    const origins = pairingOrigins(ctx);
    if (!origins.length) {
      if (isLoopbackHost(d.host)) {
        throw new HttpError(409, 'Rubicon only listens on this computer. To pair a device on your network, '
          + 'set "host" to "0.0.0.0" in config.json and restart the server. '
          + 'If your launcher or service sets RUBICON_HOST, set RUBICON_HOST=0.0.0.0 there instead.');
      }
      throw new HttpError(409, 'Rubicon couldn’t find a network address for pairing. '
        + 'Connect this computer to a network the other device can reach, then try again.');
    }
    return pairingOut(origins, 'svg');
  });
  r.get('/api/pair/:code', (ctx) => {
    requireLocal(ctx);
    return pairingStatus(pairing.find(ctx.params.code));
  });
  r.delete('/api/pair/:code', (ctx) => {
    requireLocal(ctx);
    pairing.cancel(ctx.params.code);
    return { ok: true };
  });

  /** Public: a new device sends the code from the QR link (or typed in) and is remembered from then on. */
  r.post('/api/pair/redeem', async (ctx) => {
    const body = await ctx.body();
    const name = pairing.redeem(body.code, ctx.req.headers['user-agent']);
    if (ctx.device && ctx.token) auth.forget(ctx.token); // Pairing again replaces this browser's old entry.
    const { token, device } = auth.pairDevice(name);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, token, DEVICE_COOKIE_AGE));
    return { device: { id: device.id, name: device.name }, token };
  });

  r.get('/api/devices', (ctx) => auth.devices().map((d) => ({ ...d, current: d.id === ctx.device?.id })));
  r.delete('/api/devices/:id', (ctx) => {
    if (!auth.removeDevice(intParam(ctx, 'id'))) throw new HttpError(404, 'That device is not paired.');
    return { ok: true };
  });
  /** Unpairs the browser making the request. */
  r.post('/api/devices/forget', (ctx) => {
    if (ctx.device && ctx.token) auth.forget(ctx.token);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, '', 0));
    return { ok: true };
  });

  // The Windows tray app authenticates with a per-run control token (checked in server.ts).
  r.post('/api/control/pair', (ctx) => pairingOut(pairingOrigins(ctx), 'rows'));
  r.get('/api/control/pair/:code', (ctx) => pairingStatus(pairing.find(ctx.params.code)));
  r.delete('/api/control/pair/:code', (ctx) => {
    pairing.cancel(ctx.params.code);
    return { ok: true };
  });

  function pairingOut(origins: { origin: string; label: string }[], format: 'svg' | 'rows') {
    const entry = pairing.create();
    return {
      code: formatCode(entry.code),
      expiresIn: Math.round((entry.expiresAt - Date.now()) / 1000),
      links: origins.map(({ origin, label }) => {
        const url = `${origin}/#/pair/${entry.code}`;
        return format === 'svg' ? { label, url, svg: qrSvg(url) } : { label, url, rows: qrRows(url) };
      }),
    };
  }

  function pairingStatus(entry: PairingCode | null) {
    const now = Date.now();
    if (!entry || entry.expiresAt <= now) return { status: 'expired' };
    if (entry.pairedAt !== null) return { status: 'paired', device: entry.device };
    return { status: 'waiting', expiresIn: Math.round((entry.expiresAt - now) / 1000) };
  }

  /** Addresses the new device could open: the one this request came in on (unless it's localhost), then the network. */
  function pairingOrigins(ctx: Ctx): { origin: string; label: string }[] {
    const out: { origin: string; label: string }[] = [];
    const add = (origin: string, label: string) => {
      if (!out.some((o) => o.origin === origin)) out.push({ origin, label });
    };
    const host = ctx.req.headers.host ?? '';
    if (host && !isLoopbackHost(host.replace(/:\d+$/, ''))) {
      const proto = ctx.req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      add(`${proto}://${host}`, 'The address you’re using now');
    }
    const port = ctx.req.socket.localPort;
    const bind = d.host;
    if (bind === '0.0.0.0' || bind === '::') {
      for (const a of networkAddresses()) add(`http://${a.address}:${port}`, a.label);
    } else if (!isLoopbackHost(bind)) {
      add(`http://${bind}:${port}`, 'This server');
    }
    return out;
  }

  // ---- Browsing ---------------------------------------------------------------------------
  r.get('/api/libraries', (ctx) => {
    const rows = db.prepare('SELECT * FROM libraries ORDER BY name COLLATE NOCASE').all() as unknown as LibraryRow[];
    const tally = (sql: string) => new Map((db.prepare(sql).all() as { id: number; n: number }[]).map((r) => [r.id, r.n]));
    const items = tally('SELECT library_id AS id, COUNT(*) AS n FROM items GROUP BY library_id');
    const series = tally('SELECT library_id AS id, COUNT(*) AS n FROM series GROUP BY library_id');
    return rows.map((l) => ({ ...libraryOut(l), count: (l.type === 'movies' ? items : series).get(l.id) ?? 0 }));
  });

  r.get('/api/libraries/:id', (ctx) => {
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(intParam(ctx, 'id')) as LibraryRow | undefined;
    if (!lib) throw new HttpError(404, 'Library not found.');
    const sort = ctx.query.get('sort');
    const order = ctx.query.get('order');
    const uid = ctx.user!.id;
    if (lib.type === 'movies') {
      const items = db
        .prepare(`${SUMMARY_SELECT} WHERE i.library_id = ? ${orderBy(MOVIE_SORTS, sort, order, 'i.sort_title, i.id')}`)
        .all(uid, lib.id) as unknown as SummaryRow[];
      return { library: libraryOut(lib), items: items.map(itemSummary) };
    }
    const series = db
      .prepare(`${SERIES_SELECT} WHERE s.library_id = ? GROUP BY s.id ${orderBy(SERIES_SORTS, sort, order, 's.sort_title')}`)
      .all(uid, lib.id) as unknown as SeriesListRow[];
    return { library: libraryOut(lib), series: series.map(seriesSummary) };
  });

  function seriesSummary(s: SeriesListRow) {
    return {
      id: s.id,
      libraryId: s.library_id,
      title: s.title,
      year: s.year,
      episodes: s.episodes,
      seasons: s.seasons,
      watched: s.watched ?? 0,
      addedAt: s.last_added,
      lastWatchedAt: s.last_watched,
      image: `/api/series/${s.id}/image`,
    };
  }

  function episodesOf(uid: number, seriesId: number) {
    return (db.prepare(`${SUMMARY_SELECT} WHERE i.series_id = ? ${EPISODE_ORDER}`).all(uid, seriesId) as unknown as SummaryRow[]).map(itemSummary);
  }

  r.get('/api/series/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    const s = db.prepare('SELECT * FROM series WHERE id = ?').get(id) as SeriesRow | undefined;
    if (!s) throw new HttpError(404, 'Series not found.');
    const episodes = episodesOf(ctx.user!.id, id);
    return {
      series: { id: s.id, libraryId: s.library_id, title: s.title, year: s.year, image: `/api/series/${s.id}/image` },
      episodes,
      nextUp: nextEpisode(episodes),
    };
  });

  /** First episode after the last one watched, or the first unwatched one. */
  function nextEpisode<T extends { watched: boolean; position: number }>(eps: T[]): T | null {
    const inProgress = eps.find((e) => !e.watched && e.position > 0);
    if (inProgress) return inProgress;
    let last = -1;
    eps.forEach((e, i) => e.watched && (last = i));
    return eps.slice(last + 1).find((e) => !e.watched) ?? null;
  }

  r.get('/api/items/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    const row = db.prepare(`${ITEM_SELECT} WHERE i.id = ?`).get(ctx.user!.id, id) as ItemWithProgress | undefined;
    if (!row) throw new HttpError(404, 'That item is no longer in the library.');
    let next = null;
    let previous = null;
    if (row.series_id) {
      const eps = episodesOf(ctx.user!.id, row.series_id);
      const i = eps.findIndex((e) => e.id === id);
      next = eps[i + 1] ?? null;
      previous = i > 0 ? eps[i - 1] : null;
    }
    return {
      ...itemSummary(row),
      fileName: path.basename(row.path),
      path: row.path,
      media: mediaInfo(row),
      next,
      previous,
    };
  });

  r.get('/api/home', (ctx) => {
    const uid = ctx.user!.id;
    const continueRows = db
      .prepare(`${SUMMARY_SELECT} WHERE p.watched = 0 AND p.position > 0 ORDER BY p.updated_at DESC LIMIT 20`)
      .all(uid) as unknown as SummaryRow[];
    const continueIds = new Set(continueRows.map((r) => r.id));

    // Next up: series watched recently whose next episode is not already in "continue".
    const recentSeries = db
      .prepare(
        `SELECT i.series_id AS id, MAX(p.updated_at) AS t FROM progress p JOIN items i ON i.id = p.item_id
         WHERE p.user_id = ? AND i.series_id IS NOT NULL GROUP BY i.series_id ORDER BY t DESC LIMIT 20`,
      )
      .all(uid) as { id: number }[];
    const nextUp = [];
    for (const s of recentSeries) {
      const eps = episodesOf(uid, s.id);
      const n = nextEpisode(eps);
      if (n && !continueIds.has(n.id) && eps.some((e) => e.watched)) nextUp.push(n);
    }

    const libs = db.prepare('SELECT * FROM libraries ORDER BY name COLLATE NOCASE').all() as unknown as LibraryRow[];
    const recent = libs.map((l) => {
      if (l.type === 'movies') {
        const items = db
          .prepare(`${SUMMARY_SELECT} WHERE i.library_id = ? ORDER BY i.added_at DESC, i.id DESC LIMIT 20`)
          .all(uid, l.id) as unknown as SummaryRow[];
        return { library: libraryOut(l), items: items.map(itemSummary) };
      }
      const series = db
        .prepare(`${SERIES_SELECT} WHERE s.library_id = ? GROUP BY s.id ORDER BY last_added DESC LIMIT 20`)
        .all(uid, l.id) as unknown as SeriesListRow[];
      return { library: libraryOut(l), series: series.map(seriesSummary) };
    });
    return { continueWatching: continueRows.map(itemSummary), nextUp, recent };
  });

  r.get('/api/search', (ctx) => {
    const q = (ctx.query.get('q') ?? '').trim();
    if (!q) return { movies: [], series: [], episodes: [] };
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const uid = ctx.user!.id;
    const movies = db
      .prepare(`${SUMMARY_SELECT} WHERE i.kind = 'movie' AND i.title LIKE ? ESCAPE '\\' ORDER BY i.sort_title LIMIT 40`)
      .all(uid, like) as unknown as SummaryRow[];
    const episodes = db
      .prepare(`${SUMMARY_SELECT} WHERE i.kind = 'episode' AND i.title LIKE ? ESCAPE '\\' ORDER BY s.sort_title, i.season, i.episode LIMIT 40`)
      .all(uid, like) as unknown as SummaryRow[];
    const series = db
      .prepare(`${SERIES_SELECT} WHERE s.title LIKE ? ESCAPE '\\' GROUP BY s.id ORDER BY s.sort_title LIMIT 40`)
      .all(uid, like) as unknown as SeriesListRow[];
    return { movies: movies.map(itemSummary), series: series.map(seriesSummary), episodes: episodes.map(itemSummary) };
  });

  // ---- Watch state ------------------------------------------------------------------------
  r.post('/api/items/:id/progress', async (ctx) => {
    const item = media.item(intParam(ctx, 'id'));
    const body = await ctx.body();
    const position = Math.max(0, Number(body.position) || 0);
    const duration = item.duration || Number(body.duration) || 0;
    const finished = duration > 0 && position / duration >= 0.9;
    db.prepare(
      `INSERT INTO progress (user_id, item_id, position, watched, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, item_id) DO UPDATE SET position = excluded.position, watched = excluded.watched, updated_at = excluded.updated_at`,
    ).run(ctx.user!.id, item.id, finished ? 0 : position, finished ? 1 : 0, now());
    return { watched: finished, position: finished ? 0 : position };
  });

  r.post('/api/items/:id/watched', async (ctx) => {
    const item = media.item(intParam(ctx, 'id'));
    const watched = !!(await ctx.body()).watched;
    setWatched(ctx.user!.id, [item.id], watched);
    return { watched };
  });

  r.post('/api/series/:id/watched', async (ctx) => {
    const id = intParam(ctx, 'id');
    const body = await ctx.body();
    const watched = !!body.watched;
    const season = body.season;
    const ids = (season === undefined
      ? db.prepare('SELECT id FROM items WHERE series_id = ?').all(id)
      : db.prepare('SELECT id FROM items WHERE series_id = ? AND season IS ?').all(id, season)) as { id: number }[];
    setWatched(ctx.user!.id, ids.map((r) => r.id), watched);
    return { watched, count: ids.length };
  });

  function setWatched(uid: number, ids: number[], watched: boolean) {
    const stmt = db.prepare(
      `INSERT INTO progress (user_id, item_id, position, watched, updated_at) VALUES (?, ?, 0, ?, ?)
       ON CONFLICT (user_id, item_id) DO UPDATE SET position = 0, watched = excluded.watched, updated_at = excluded.updated_at`,
    );
    const t = now();
    for (const id of ids) stmt.run(uid, id, watched ? 1 : 0, t);
  }

  // ---- Media delivery ---------------------------------------------------------------------
  r.get('/api/items/:id/direct', (ctx) => media.direct(ctx.req, ctx.res, media.item(intParam(ctx, 'id'))));
  r.get('/api/items/:id/plan', (ctx) => media.plan(media.item(intParam(ctx, 'id')), ctx.query));
  r.get('/api/items/:id/transcode', (ctx) => media.transcode(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), ctx.query));
  r.get('/api/hls/:sid/:file', (ctx) => media.hlsFile(ctx.req, ctx.res, ctx.params.sid, ctx.params.file));
  r.delete('/api/hls/:sid', async (ctx) => {
    await media.stopHls(ctx.params.sid);
    return { ok: true };
  });
  r.get('/api/items/:id/subtitles/:key', (ctx) => {
    const key = ctx.params.key.replace(/\.vtt$/, '');
    if (!/^[sx]\d+$/.test(key)) throw new HttpError(400, 'Invalid subtitle key.');
    return media.subtitle(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), key);
  });
  r.get('/api/items/:id/image', (ctx) => media.itemImage(ctx.req, ctx.res, media.imageSource(intParam(ctx, 'id'))));
  r.get('/api/series/:id/image', (ctx) => media.seriesImage(ctx.req, ctx.res, intParam(ctx, 'id')));

  // ---- Administration ---------------------------------------------------------------------
  r.post('/api/libraries', async (ctx) => {
    const { name, type, paths } = validateLibrary(await ctx.body());
    const res = db.prepare('INSERT INTO libraries (name, type, paths, created_at) VALUES (?, ?, ?, ?)').run(name, type, JSON.stringify(paths), now());
    const id = Number(res.lastInsertRowid);
    scanner.enqueue([id]);
    return libraryOut(db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow);
  });

  r.put('/api/libraries/:id', async (ctx) => {
    const id = intParam(ctx, 'id');
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as LibraryRow | undefined;
    if (!lib) throw new HttpError(404, 'Library not found.');
    const { name, paths } = validateLibrary({ ...(await ctx.body()), type: lib.type });
    db.prepare('UPDATE libraries SET name = ?, paths = ? WHERE id = ?').run(name, JSON.stringify(paths), id);
    scanner.enqueue([id]);
    return libraryOut(db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow);
  });

  r.delete('/api/libraries/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    if (scanner.status.running && scanner.status.libraryId === id) throw new HttpError(409, 'This library is being scanned. Delete it when the scan finishes.');
    db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
    return { ok: true };
  });

  r.post('/api/libraries/:id/scan', (ctx) => {
    scanner.enqueue([intParam(ctx, 'id')]);
    return scanner.status;
  });

  r.post('/api/scan', (ctx) => {
    scanner.enqueueAll();
    return scanner.status;
  });

  r.get('/api/scan', () => scanner.status);

  r.get('/api/settings', async (ctx) => {
    return {
      config: store.config,
      configFile: store.file,
      dataDir: store.dataDir,
      platform: process.platform,
      node: process.version,
      ffmpegResolved: { ffmpeg: d.ff.ffmpeg, ffprobe: d.ff.ffprobe },
      versions: await d.ff.version(),
      activeTranscodes: media.transcodes.size,
      hwAccelOptions: HW_ACCELS,
      canChangePrograms: ctx.local,
    };
  });

  r.put('/api/settings', async (ctx) => {
    const body = await ctx.body();
    const allowed: (keyof Config)[] = ['ffmpegPath', 'ffprobePath', 'hwAccel', 'vaapiDevice', 'maxTranscodes', 'maxHlsCacheBytes', 'scanIntervalMinutes'];
    const patch: Partial<Config> = {};
    for (const k of allowed) if (k in body) (patch as any)[k] = body[k];
    // A paired device that could pick the ffmpeg program could run anything on this computer, and its cookie
    // travels over plain HTTP unless there's an HTTPS proxy in front.
    if (!ctx.local && LOCAL_ONLY_SETTINGS.some((k) => k in patch && patch[k] !== store.config[k])) {
      throw new HttpError(403, 'The ffmpeg location can only be changed on the computer running Rubicon.');
    }
    const cfg = store.update(patch);
    d.onConfigChange(cfg);
    return { config: cfg };
  });

  /** Folder picker for adding libraries. Lists drives on Windows when no path is given. */
  r.get('/api/fs', (ctx) => {
    const p = ctx.query.get('path') ?? '';
    if (!p) {
      if (process.platform === 'win32') {
        const drives = [];
        for (let c = 65; c <= 90; c++) {
          const root = String.fromCharCode(c) + ':\\';
          if (fs.existsSync(root)) drives.push({ name: root, path: root });
        }
        return { path: '', parent: null, dirs: drives };
      }
      return listDir('/');
    }
    return listDir(p);
  });

  function listDir(p: string) {
    const abs = path.resolve(p);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      throw new HttpError(400, `Cannot open ${abs}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    }
    const dirs = entries
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.') && !e.name.startsWith('$'))
      .map((e) => ({ name: e.name, path: path.join(abs, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const parent = path.dirname(abs);
    return { path: abs, parent: parent === abs ? (process.platform === 'win32' ? '' : null) : parent, dirs };
  }
}

function validateLibrary(body: any): { name: string; type: 'movies' | 'shows'; paths: string[] } {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new HttpError(400, 'Give the library a name.');
  if (body.type !== 'movies' && body.type !== 'shows') throw new HttpError(400, 'Library type must be movies or shows.');
  if (!Array.isArray(body.paths) || body.paths.length === 0) throw new HttpError(400, 'Add at least one folder.');
  const paths: string[] = [];
  for (const p of body.paths) {
    if (typeof p !== 'string' || !path.isAbsolute(p.trim())) throw new HttpError(400, `Use a full folder path, for example ${process.platform === 'win32' ? 'D:\\Movies' : '/srv/media/movies'}.`);
    const abs = path.resolve(p.trim());
    try {
      if (!fs.statSync(abs).isDirectory()) throw new Error();
    } catch {
      throw new HttpError(400, `The server cannot open the folder ${abs}.`);
    }
    if (!paths.includes(abs)) paths.push(abs);
  }
  return { name, type: body.type, paths };
}
