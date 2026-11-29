import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { validateCredentials, type Auth } from './auth.ts';
import { HW_ACCELS, type Config, type ConfigStore } from './config.ts';
import { now, type ItemRow, type LibraryRow, type SeriesRow } from './db.ts';
import type { FFmpeg } from './ffmpeg.ts';
import { HttpError, type Ctx, type Router } from './http.ts';
import { mediaInfo, type MediaService } from './media.ts';
import type { Scanner } from './scanner.ts';

export interface Deps {
  db: DatabaseSync;
  auth: Auth;
  store: ConfigStore;
  ff: FFmpeg;
  scanner: Scanner;
  media: MediaService;
  onConfigChange: (cfg: Config) => void;
}

const SESSION_COOKIE = 'ovs_session';

type ItemWithProgress = ItemRow & { p_position: number | null; p_watched: number | null; p_updated: number | null; series_title?: string };

const ITEM_SELECT = `
  SELECT i.*, p.position AS p_position, p.watched AS p_watched, p.updated_at AS p_updated, s.title AS series_title
  FROM items i
  LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
  LEFT JOIN series s ON s.id = i.series_id`;

function itemSummary(r: ItemWithProgress) {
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
    addedAt: r.added_at,
    image: `/api/items/${r.id}/image`,
    position: r.p_position ?? 0,
    watched: !!r.p_watched,
  };
}

function libraryOut(l: LibraryRow, admin: boolean) {
  return { id: l.id, name: l.name, type: l.type, lastScanAt: l.last_scan_at, ...(admin ? { paths: JSON.parse(l.paths) } : {}) };
}

function intParam(ctx: Ctx, key: string): number {
  const n = Number(ctx.params[key]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `Invalid ${key}.`);
  return n;
}

function requireAdmin(ctx: Ctx) {
  if (!ctx.user?.is_admin) throw new HttpError(403, 'Only administrators can do that.');
}

function sessionCookie(token: string, maxAge: number) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

export function registerRoutes(r: Router, d: Deps) {
  const { db, auth, store, scanner, media } = d;

  // ---- Setup and sessions (public) -------------------------------------------------------
  r.get('/api/setup', () => ({ needsSetup: auth.userCount() === 0 }));

  r.post('/api/setup', async (ctx) => {
    if (auth.userCount() > 0) throw new HttpError(409, 'Setup is already done. Sign in instead.');
    const body = await ctx.body();
    const { username, password } = validateCredentials(body.username, body.password);
    auth.createUser(username, password, true);
    return startSession(ctx, username, password);
  });

  r.post('/api/login', async (ctx) => {
    const body = await ctx.body();
    if (typeof body.username !== 'string' || typeof body.password !== 'string') throw new HttpError(400, 'Enter a username and password.');
    return startSession(ctx, body.username.trim(), body.password);
  });

  function startSession(ctx: Ctx, username: string, password: string) {
    const s = auth.login(username, password);
    if (!s) throw new HttpError(401, 'That username and password do not match.');
    ctx.res.setHeader('Set-Cookie', sessionCookie(s.token, 60 * 60 * 24 * 90));
    return { user: { id: s.user.id, username: s.user.username, isAdmin: !!s.user.is_admin }, token: s.token };
  }

  r.post('/api/logout', (ctx) => {
    if (ctx.token) auth.logout(ctx.token);
    ctx.res.setHeader('Set-Cookie', sessionCookie('', 0));
    return { ok: true };
  });

  r.get('/api/me', (ctx) => ({ id: ctx.user!.id, username: ctx.user!.username, isAdmin: !!ctx.user!.is_admin }));

  r.post('/api/me/password', async (ctx) => {
    const body = await ctx.body();
    const row = db.prepare('SELECT username FROM users WHERE id = ?').get(ctx.user!.id) as { username: string };
    if (!auth.login(row.username, String(body.current ?? ''))) throw new HttpError(400, 'Your current password is not correct.');
    const { password } = validateCredentials(row.username, body.password);
    auth.setPassword(ctx.user!.id, password);
    ctx.res.setHeader('Set-Cookie', sessionCookie('', 0));
    return { ok: true };
  });

  // ---- Browsing ---------------------------------------------------------------------------
  r.get('/api/libraries', (ctx) => {
    const rows = db.prepare('SELECT * FROM libraries ORDER BY name COLLATE NOCASE').all() as unknown as LibraryRow[];
    return rows.map((l) => {
      const count = l.type === 'movies'
        ? (db.prepare('SELECT COUNT(*) AS n FROM items WHERE library_id = ?').get(l.id) as { n: number }).n
        : (db.prepare('SELECT COUNT(*) AS n FROM series WHERE library_id = ?').get(l.id) as { n: number }).n;
      return { ...libraryOut(l, !!ctx.user!.is_admin), count };
    });
  });

  r.get('/api/libraries/:id', (ctx) => {
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(intParam(ctx, 'id')) as LibraryRow | undefined;
    if (!lib) throw new HttpError(404, 'Library not found.');
    const sort = ctx.query.get('sort') ?? 'title';
    const uid = ctx.user!.id;
    if (lib.type === 'movies') {
      const order = { title: 'i.sort_title', added: 'i.added_at DESC', year: 'i.year DESC, i.sort_title' }[sort] ?? 'i.sort_title';
      const items = db.prepare(`${ITEM_SELECT} WHERE i.library_id = ? ORDER BY ${order}`).all(uid, lib.id) as unknown as ItemWithProgress[];
      return { library: libraryOut(lib, !!ctx.user!.is_admin), items: items.map(itemSummary) };
    }
    const order = { title: 's.sort_title', added: 'last_added DESC', year: 's.year DESC, s.sort_title' }[sort] ?? 's.sort_title';
    const series = db
      .prepare(
        `SELECT s.*, COUNT(i.id) AS episodes, SUM(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END) AS watched, MAX(i.added_at) AS last_added,
                COUNT(DISTINCT i.season) AS seasons
         FROM series s JOIN items i ON i.series_id = s.id
         LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
         WHERE s.library_id = ? GROUP BY s.id ORDER BY ${order}`,
      )
      .all(uid, lib.id) as any[];
    return { library: libraryOut(lib, !!ctx.user!.is_admin), series: series.map(seriesSummary) };
  });

  function seriesSummary(s: SeriesRow & { episodes: number; watched: number | null; last_added: number; seasons: number }) {
    return {
      id: s.id,
      libraryId: s.library_id,
      title: s.title,
      year: s.year,
      episodes: s.episodes,
      seasons: s.seasons,
      watched: s.watched ?? 0,
      addedAt: s.last_added,
      image: `/api/series/${s.id}/image`,
    };
  }

  r.get('/api/series/:id', (ctx) => {
    const id = intParam(ctx, 'id');
    const s = db.prepare('SELECT * FROM series WHERE id = ?').get(id) as SeriesRow | undefined;
    if (!s) throw new HttpError(404, 'Series not found.');
    const eps = db
      .prepare(`${ITEM_SELECT} WHERE i.series_id = ? ORDER BY i.season IS NULL, i.season, i.episode IS NULL, i.episode, i.sort_title`)
      .all(ctx.user!.id, id) as unknown as ItemWithProgress[];
    const episodes = eps.map(itemSummary);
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
      const eps = db
        .prepare(`${ITEM_SELECT} WHERE i.series_id = ? ORDER BY i.season IS NULL, i.season, i.episode IS NULL, i.episode, i.sort_title`)
        .all(ctx.user!.id, row.series_id) as unknown as ItemWithProgress[];
      const i = eps.findIndex((e) => e.id === id);
      next = eps[i + 1] ? itemSummary(eps[i + 1]) : null;
      previous = i > 0 ? itemSummary(eps[i - 1]) : null;
    }
    return {
      ...itemSummary(row),
      fileName: path.basename(row.path),
      ...(ctx.user!.is_admin ? { path: row.path } : {}),
      media: mediaInfo(row),
      next,
      previous,
    };
  });

  r.get('/api/home', (ctx) => {
    const uid = ctx.user!.id;
    const continueRows = db
      .prepare(`${ITEM_SELECT} WHERE p.watched = 0 AND p.position > 0 ORDER BY p.updated_at DESC LIMIT 20`)
      .all(uid) as unknown as ItemWithProgress[];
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
      const eps = (db
        .prepare(`${ITEM_SELECT} WHERE i.series_id = ? ORDER BY i.season IS NULL, i.season, i.episode IS NULL, i.episode, i.sort_title`)
        .all(uid, s.id) as unknown as ItemWithProgress[]).map(itemSummary);
      const n = nextEpisode(eps);
      if (n && !continueIds.has(n.id) && eps.some((e) => e.watched)) nextUp.push(n);
    }

    const libs = db.prepare('SELECT * FROM libraries ORDER BY name COLLATE NOCASE').all() as unknown as LibraryRow[];
    const recent = libs.map((l) => {
      if (l.type === 'movies') {
        const items = db.prepare(`${ITEM_SELECT} WHERE i.library_id = ? ORDER BY i.added_at DESC, i.id DESC LIMIT 20`).all(uid, l.id) as unknown as ItemWithProgress[];
        return { library: libraryOut(l, false), items: items.map(itemSummary) };
      }
      const series = db
        .prepare(
          `SELECT s.*, COUNT(i.id) AS episodes, SUM(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END) AS watched, MAX(i.added_at) AS last_added,
                  COUNT(DISTINCT i.season) AS seasons
           FROM series s JOIN items i ON i.series_id = s.id
           LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
           WHERE s.library_id = ? GROUP BY s.id ORDER BY last_added DESC LIMIT 20`,
        )
        .all(uid, l.id) as any[];
      return { library: libraryOut(l, false), series: series.map(seriesSummary) };
    });
    return { continueWatching: continueRows.map(itemSummary), nextUp, recent };
  });

  r.get('/api/search', (ctx) => {
    const q = (ctx.query.get('q') ?? '').trim();
    if (!q) return { movies: [], series: [], episodes: [] };
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const uid = ctx.user!.id;
    const movies = db
      .prepare(`${ITEM_SELECT} WHERE i.kind = 'movie' AND i.title LIKE ? ESCAPE '\\' ORDER BY i.sort_title LIMIT 40`)
      .all(uid, like) as unknown as ItemWithProgress[];
    const episodes = db
      .prepare(`${ITEM_SELECT} WHERE i.kind = 'episode' AND i.title LIKE ? ESCAPE '\\' ORDER BY s.sort_title, i.season, i.episode LIMIT 40`)
      .all(uid, like) as unknown as ItemWithProgress[];
    const series = db
      .prepare(
        `SELECT s.*, COUNT(i.id) AS episodes, SUM(CASE WHEN p.watched = 1 THEN 1 ELSE 0 END) AS watched, MAX(i.added_at) AS last_added,
                COUNT(DISTINCT i.season) AS seasons
         FROM series s JOIN items i ON i.series_id = s.id
         LEFT JOIN progress p ON p.item_id = i.id AND p.user_id = ?
         WHERE s.title LIKE ? ESCAPE '\\' GROUP BY s.id ORDER BY s.sort_title LIMIT 40`,
      )
      .all(uid, like) as any[];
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
  r.get('/api/items/:id/subtitles/:key', (ctx) => {
    const key = ctx.params.key.replace(/\.vtt$/, '');
    if (!/^[sx]\d+$/.test(key)) throw new HttpError(400, 'Invalid subtitle key.');
    return media.subtitle(ctx.req, ctx.res, media.item(intParam(ctx, 'id')), key);
  });
  r.get('/api/items/:id/image', (ctx) => media.itemImage(ctx.req, ctx.res, media.item(intParam(ctx, 'id'))));
  r.get('/api/series/:id/image', (ctx) => media.seriesImage(ctx.req, ctx.res, intParam(ctx, 'id')));

  // ---- Administration ---------------------------------------------------------------------
  r.post('/api/libraries', async (ctx) => {
    requireAdmin(ctx);
    const { name, type, paths } = validateLibrary(await ctx.body());
    const res = db.prepare('INSERT INTO libraries (name, type, paths, created_at) VALUES (?, ?, ?, ?)').run(name, type, JSON.stringify(paths), now());
    const id = Number(res.lastInsertRowid);
    scanner.enqueue([id]);
    return libraryOut(db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow, true);
  });

  r.put('/api/libraries/:id', async (ctx) => {
    requireAdmin(ctx);
    const id = intParam(ctx, 'id');
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as LibraryRow | undefined;
    if (!lib) throw new HttpError(404, 'Library not found.');
    const { name, paths } = validateLibrary({ ...(await ctx.body()), type: lib.type });
    db.prepare('UPDATE libraries SET name = ?, paths = ? WHERE id = ?').run(name, JSON.stringify(paths), id);
    scanner.enqueue([id]);
    return libraryOut(db.prepare('SELECT * FROM libraries WHERE id = ?').get(id) as unknown as LibraryRow, true);
  });

  r.delete('/api/libraries/:id', (ctx) => {
    requireAdmin(ctx);
    const id = intParam(ctx, 'id');
    if (scanner.status.running && scanner.status.libraryId === id) throw new HttpError(409, 'This library is being scanned. Delete it when the scan finishes.');
    db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
    return { ok: true };
  });

  r.post('/api/libraries/:id/scan', (ctx) => {
    requireAdmin(ctx);
    scanner.enqueue([intParam(ctx, 'id')]);
    return scanner.status;
  });

  r.post('/api/scan', (ctx) => {
    requireAdmin(ctx);
    scanner.enqueueAll();
    return scanner.status;
  });

  r.get('/api/scan', () => scanner.status);

  r.get('/api/users', (ctx) => {
    requireAdmin(ctx);
    return (db.prepare('SELECT id, username, is_admin, created_at FROM users ORDER BY username COLLATE NOCASE').all() as any[]).map((u) => ({
      id: u.id,
      username: u.username,
      isAdmin: !!u.is_admin,
      createdAt: u.created_at,
    }));
  });

  r.post('/api/users', async (ctx) => {
    requireAdmin(ctx);
    const body = await ctx.body();
    const { username, password } = validateCredentials(body.username, body.password);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, 'That username is taken.');
    const u = auth.createUser(username, password, !!body.isAdmin);
    return { id: u.id, username: u.username, isAdmin: !!u.is_admin };
  });

  r.put('/api/users/:id', async (ctx) => {
    requireAdmin(ctx);
    const id = intParam(ctx, 'id');
    const body = await ctx.body();
    const u = db.prepare('SELECT id, username, is_admin FROM users WHERE id = ?').get(id) as { id: number; username: string; is_admin: number } | undefined;
    if (!u) throw new HttpError(404, 'User not found.');
    if (typeof body.password === 'string' && body.password) auth.setPassword(id, validateCredentials(u.username, body.password).password);
    if (typeof body.isAdmin === 'boolean') {
      if (!body.isAdmin && u.is_admin && adminCount() <= 1) throw new HttpError(409, 'There must be at least one administrator.');
      db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(body.isAdmin ? 1 : 0, id);
    }
    return { ok: true };
  });

  r.delete('/api/users/:id', (ctx) => {
    requireAdmin(ctx);
    const id = intParam(ctx, 'id');
    if (id === ctx.user!.id) throw new HttpError(409, 'You cannot delete your own account while signed in to it.');
    const u = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(id) as { is_admin: number } | undefined;
    if (u?.is_admin && adminCount() <= 1) throw new HttpError(409, 'There must be at least one administrator.');
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return { ok: true };
  });

  function adminCount() {
    return (db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get() as { n: number }).n;
  }

  r.get('/api/settings', async (ctx) => {
    requireAdmin(ctx);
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
    };
  });

  r.put('/api/settings', async (ctx) => {
    requireAdmin(ctx);
    const body = await ctx.body();
    const allowed: (keyof Config)[] = ['ffmpegPath', 'ffprobePath', 'hwAccel', 'vaapiDevice', 'maxTranscodes', 'scanIntervalMinutes'];
    const patch: Partial<Config> = {};
    for (const k of allowed) if (k in body) (patch as any)[k] = body[k];
    const cfg = store.update(patch);
    d.onConfigChange(cfg);
    return { config: cfg };
  });

  /** Folder picker for adding libraries. Lists drives on Windows when no path is given. */
  r.get('/api/fs', (ctx) => {
    requireAdmin(ctx);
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
