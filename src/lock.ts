// Folders hidden behind a 6-digit PIN. Each locked folder has its own PIN, and a device that enters it sees that
// folder until it's idle for 15 minutes, locks it again or closes the browser. Nothing on disk changes: the lock is
// a row in library.db, and the catalog leaves the folder's files out of what a request may see (see `visible` in
// src/catalog.ts).
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { RowFilter } from './catalog.ts';
import { HttpError, parseCookies } from './http.ts';

export const UNLOCK_COOKIE = 'rubicon_unlock';
/** Clients without cookies (the CLI) send the unlock token in this header instead. */
export const UNLOCK_HEADER = 'x-rubicon-unlock';
export const IDLE_MS = 15 * 60_000;
const LIBRARY_PREFIX = 'library:';
const PIN = /^\d{6}$/;
const AGENT_CLIENT = /cli-anything|rubicon-agent/i;

export function libraryLockKey(libraryId: number) {
  return `${LIBRARY_PREFIX}${libraryId}`;
}

export function isLibraryLockPath(value: string) {
  return value.startsWith(LIBRARY_PREFIX);
}

/** Whether a request comes from an AI agent or automation CLI, which must never see unlocked folders. */
export function isAgentRequest(req: IncomingMessage): boolean {
  const agent = req.headers['x-rubicon-agent'];
  if (typeof agent === 'string' ? agent.trim().length > 0 : Array.isArray(agent) && agent.some((v) => v.trim().length > 0)) {
    return true;
  }
  const requestedWith = req.headers['x-requested-with'];
  if (typeof requestedWith === 'string') return AGENT_CLIENT.test(requestedWith);
  if (Array.isArray(requestedWith)) return requestedWith.some((v) => AGENT_CLIENT.test(v));
  return false;
}
/** Wrong PINs a device may enter before it has to wait. */
const FREE_GUESSES = 5;
const FIRST_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 60 * 60_000;
/** Wrong PINs from every device together, within an hour, that pause unlocking for everyone for an hour. */
const ALL_DEVICES_LIMIT = 20;
const ALL_DEVICES_PAUSE_MS = 60 * 60_000;
// scrypt with 16 MiB of memory: slow enough to make guessing from a copied database costly, quick enough to check
// every folder's PIN when someone unlocks.
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export interface LockedFolder {
  id: number;
  path: string;
  name: string;
  addedAt: number;
}

interface Folder extends LockedFolder {
  key: string;
  hash: string;
  libraryId?: number;
}

interface Unlocked {
  /** Who unlocked: a paired device's session token, or `local` for this computer. */
  owner: string;
  folders: Set<number>;
  lastUsed: number;
}

/** What one request may see. */
interface Scope {
  unlocked: ReadonlySet<number>;
  /** Set when the request touched a file in a folder it unlocked: its answer mustn't be cached. */
  sawLocked: boolean;
  /** Active for the entire handler lifetime (even across client aborts); cleared once the handler settles. */
  active: boolean;
}

export function ensureLockTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS locked_folders (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      path_key TEXT NOT NULL UNIQUE,   -- path as compared: see folderKey
      pin_hash TEXT NOT NULL,          -- scrypt; the PIN itself is never stored
      added_at INTEGER NOT NULL
    );
  `);
}

/** Folders compare without case on Windows and macOS, whose disks usually ignore it, and without a trailing separator. */
export function folderKey(folder: string, platform: NodeJS.Platform = process.platform) {
  if (!folder || isLibraryLockPath(folder)) return folder;
  const windows = platform === 'win32';
  const format = windows ? path.win32 : path.posix;
  let key = format.normalize(windows ? folder.replaceAll('/', '\\') : folder);
  const sep = windows ? '\\' : '/';
  const root = format.parse(key).root;
  while (key.length > root.length && key.endsWith(sep)) key = key.slice(0, -1);
  return windows || platform === 'darwin' ? key.toLowerCase() : key;
}

/** Whether `file` (a key) is `folder` (a key) or inside it. `/a/b` is not inside `/a/bc`. */
export function insideFolder(file: string, folder: string, platform: NodeJS.Platform = process.platform) {
  if (file === folder) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  return file.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Who is asking, for unlocks and wrong-PIN limits: this computer, a paired device, or another trusted address. */
export function lockOwner(ctx: { local: boolean; token: string | undefined; req: IncomingMessage }) {
  if (ctx.local) return 'local';
  return ctx.token ? `device:${ctx.token}` : `address:${ctx.req.socket.remoteAddress ?? ''}`;
}

/** The unlock token a request carries: the cookie, or the header for clients without cookies. */
export function unlockToken(req: IncomingMessage): string | undefined {
  const header = req.headers[UNLOCK_HEADER];
  if (typeof header === 'string' && header) return header;
  return parseCookies(req.headers.cookie)[UNLOCK_COOKIE] || undefined;
}

/**
 * Removes every lock, or the one on `folder`, straight from library.db, without a PIN. For whoever can run
 * Rubicon's own code on the computer (`npm run reset-locks`): they can read the data folder anyway. A running server
 * notices the change on its next request. Returns how many locks were removed.
 */
export function resetLocks(db: DatabaseSync, folder?: string, platform: NodeJS.Platform = process.platform): number {
  ensureLockTables(db);
  const res = folder === undefined
    ? db.prepare('DELETE FROM locked_folders').run()
    : db.prepare('DELETE FROM locked_folders WHERE path_key = ?').run(folderKey(folder, platform));
  return Number(res.changes);
}

export function checkPin(pin: unknown): string {
  if (typeof pin !== 'string' || !PIN.test(pin)) throw new HttpError(400, 'Enter a PIN of 6 digits.');
  return pin;
}

function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16);
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }, (err, key) => {
      if (err) reject(err);
      else resolve(`scrypt:${SCRYPT.N}:${SCRYPT.r}:${SCRYPT.p}:${salt.toString('base64')}:${key.toString('base64')}`);
    });
  });
}

function pinMatches(pin: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split(':');
  if (kind !== 'scrypt' || !salt || !hash) return Promise.resolve(false);
  const expected = Buffer.from(hash, 'base64');
  return new Promise((resolve) => {
    scrypt(pin, Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p) }, (err, key) => {
      resolve(!err && key.length === expected.length && timingSafeEqual(key, expected));
    });
  });
}

export interface LockOptions {
  now?: () => number;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

export class Locks {
  private db: DatabaseSync;
  private now: () => number;
  private platform: NodeJS.Platform;
  private log: (line: string) => void;
  private folders: Folder[] = [];
  private unlocks = new Map<string, Unlocked>();
  private scopes = new AsyncLocalStorage<Scope>();
  /** Wrong PINs in a row from each device, and when it may try again. */
  private guesses = new Map<string, { wrong: number; until: number }>();
  /** When each recent wrong PIN was entered, from any device. */
  private recentWrong: number[] = [];
  private everyoneWaitsUntil = 0;
  /** SQLite's count of changes made by other connections, such as `npm run reset-locks`. */
  private dataVersion = -1;
  private dataVersionStmt: ReturnType<DatabaseSync['prepare']>;

  /** For the catalog: hides the files of folders the current request hasn't unlocked. */
  readonly filter: RowFilter = {
    active: () => this.folders.length > 0 && !!this.scope(),
    hidden: (file) => this.hidden(file),
    hiddenLibrary: (libraryId) => this.hiddenLibrary(libraryId),
    hiddenKeys: (platform) => this.hiddenKeys(platform),
  };

  constructor(db: DatabaseSync, opts: LockOptions = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.platform = opts.platform ?? process.platform;
    this.log = opts.log ?? ((line) => console.warn(line));
    ensureLockTables(db);
    this.dataVersionStmt = db.prepare('PRAGMA data_version');
    this.reloadIfChanged();
  }

  /** Reads the locks again when another program changed the database. */
  private reloadIfChanged() {
    const { data_version: version } = this.dataVersionStmt.get() as { data_version: number };
    if (version === this.dataVersion) return;
    this.dataVersion = version;
    this.load();
  }

  private load() {
    const before = this.folders;
    const rows = this.db.prepare('SELECT id, path, path_key, pin_hash, added_at FROM locked_folders ORDER BY id').all() as
      { id: number; path: string; path_key: string; pin_hash: string; added_at: number }[];
    const libraryNames = new Map<number, string>();
    if (rows.some((r) => isLibraryLockPath(r.path))) {
      try {
        for (const lib of this.db.prepare('SELECT id, name FROM libraries').all() as { id: number; name: string }[]) {
          libraryNames.set(lib.id, lib.name);
        }
      } catch {}
    }
    this.folders = rows.map((r) => {
      if (isLibraryLockPath(r.path)) {
        const libraryId = Number(r.path.slice(LIBRARY_PREFIX.length));
        return {
          id: r.id,
          path: r.path,
          key: r.path_key,
          hash: r.pin_hash,
          addedAt: r.added_at,
          libraryId,
          name: libraryNames.get(libraryId) ?? 'Locked library',
        };
      }
      return {
        id: r.id, path: r.path, key: r.path_key, hash: r.pin_hash, addedAt: r.added_at, name: folderName(r.path, this.platform),
      };
    });
    // SQLite gives a removed lock's id to a new one, so an unlock mustn't outlive its lock, whoever removed it.
    const kept = new Set(before.filter((f) => this.current(f)).map((f) => f.id));
    for (const rec of this.unlocks.values()) for (const id of rec.folders) if (!kept.has(id)) rec.folders.delete(id);
  }

  /** Whether this is still one of the locks, and not another with its id: the salt makes every hash different. */
  private current(folder: Folder) {
    return this.folders.some((f) => f.id === folder.id && f.hash === folder.hash);
  }

  /**
   * The database version the locks were read at, for a request that sees no locked folder. Null while it has one
   * unlocked (or outside a request): that answer must not be kept, since the unlock ends without the database changing.
   */
  lockedVersion(): number | null {
    return this.scope()?.unlocked.size === 0 ? this.dataVersion : null;
  }

  private scope() {
    const s = this.scopes.getStore();
    return s?.active ? s : undefined;
  }

  /** Runs `fn` (and any background work it starts) explicitly outside any HTTP request lock scope. */
  unscoped<T>(fn: () => T): T {
    return this.scopes.exit(fn);
  }

  /** Request-independent check: whether a library is locked as a whole (regardless of any device unlock). */
  isLockedLibrary(libraryId: number): boolean {
    this.reloadIfChanged();
    return this.folders.some((f) => f.libraryId === libraryId);
  }

  /** Request-independent check: whether `file` or its library is locked (regardless of any device unlock). */
  isLocked(file: string, libraryId?: number): boolean {
    this.reloadIfChanged();
    if (!this.folders.length) return false;
    if (libraryId != null && this.folders.some((f) => f.libraryId === libraryId)) return true;
    if (!file) return false;
    const key = folderKey(file, this.platform);
    return this.folders.some((f) => f.libraryId === undefined && insideFolder(key, f.key, this.platform));
  }

  /** Whether the current request scope has at least one locked folder hidden from it. */
  hidesAnything(): boolean {
    this.reloadIfChanged();
    const scope = this.scope();
    if (!scope || !this.folders.length) return false;
    return this.folders.some((f) => !scope.unlocked.has(f.id));
  }

  // ---- Requests -----------------------------------------------------------------------------

  /**
   * Answers one request with what its device may see. `token` is the unlock cookie or header, `owner` the device
   * asking. `renew` keeps an unlock alive; status polling passes false so an open page alone doesn't.
   * When `opts.denyUnlock` is true (e.g. AI agent / CLI requests), unlock tokens are ignored.
   */
  run<T>(
    res: ServerResponse,
    token: string | undefined,
    owner: string,
    renew: boolean,
    handler: () => T,
    opts?: { denyUnlock?: boolean },
  ): T {
    this.reloadIfChanged();
    const unlocked: ReadonlySet<number> = opts?.denyUnlock ? new Set() : this.unlockedBy(token, owner, renew);
    const scope: Scope = { unlocked, sawLocked: false, active: true };
    // Anything from a folder the device unlocked is sent with no-store, so it doesn't stay in the browser's cache
    // after the folder locks again. Handlers send headers in writeHead (directly, or through write and end).
    const writeHead = res.writeHead;
    res.writeHead = function (this: ServerResponse, ...args: any[]) {
      if (scope.sawLocked) {
        const headers = args.find((a, i) => i > 0 && a && typeof a === 'object' && !Array.isArray(a));
        if (headers) for (const name of Object.keys(headers)) if (name.toLowerCase() === 'cache-control') delete headers[name];
        this.setHeader('Cache-Control', 'no-store');
      }
      return (writeHead as (...a: any[]) => ServerResponse).apply(this, args);
    } as typeof res.writeHead;
    return this.scopes.run(scope, () => {
      try {
        const result = handler();
        if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
          return (result as unknown as Promise<unknown>).finally(() => { scope.active = false; }) as unknown as T;
        }
        scope.active = false;
        return result;
      } catch (err) {
        scope.active = false;
        throw err;
      }
    });
  }

  /** Whether the current request is kept from seeing `file`. Outside a request nothing is hidden. */
  hidden(file: string): boolean {
    const scope = this.scope();
    if (!scope || !this.folders.length) return false;
    const key = folderKey(file, this.platform);
    let hidden = false;
    for (const f of this.folders) {
      if (f.libraryId !== undefined) continue;
      if (!insideFolder(key, f.key, this.platform)) continue;
      if (scope.unlocked.has(f.id)) scope.sawLocked = true;
      else hidden = true;
    }
    return hidden;
  }

  /** Whether the current request is kept from seeing a library locked as a whole (e.g. a whole-computer library). */
  hiddenLibrary(libraryId: number): boolean {
    const scope = this.scope();
    if (!scope || !this.folders.length) return false;
    let hidden = false;
    for (const f of this.folders) {
      if (f.libraryId !== libraryId) continue;
      if (scope.unlocked.has(f.id)) scope.sawLocked = true;
      else hidden = true;
    }
    return hidden;
  }

  /** What the current request is kept from seeing, for list queries to find by index (see `RowFilter`). */
  private hiddenKeys(platform: NodeJS.Platform): { paths: string[]; libraries: number[] } | null {
    if (platform !== this.platform) return null;
    const scope = this.scope();
    const paths: string[] = [];
    const libraries: number[] = [];
    if (!scope) return { paths, libraries };
    const sep = platform === 'win32' ? '\\' : '/';
    for (const f of this.folders) {
      // A list doesn't say which folders its rows are in, so it counts as holding files from every unlocked one.
      if (scope.unlocked.has(f.id)) scope.sawLocked = true;
      else if (f.libraryId !== undefined) {
        if (Number.isSafeInteger(f.libraryId)) libraries.push(f.libraryId);
      } else if (!f.key || f.key.endsWith(sep) || /[\0\ufffd]/.test(f.key) || !f.key.isWellFormed()) {
        return null; // A name SQLite may hold in other bytes than JavaScript shows, or not a plain folder.
      } else paths.push(f.key);
    }
    return { paths, libraries };
  }

  /** Whether a device may see `file` (and optionally its library), outside its own requests (for events). */
  visibleTo(token: string | undefined, owner: string, file: string, libraryId?: number): boolean {
    this.reloadIfChanged();
    if (!this.folders.length) return true;
    const unlocked = this.record(token, owner)?.folders;
    const key = folderKey(file, this.platform);
    return this.folders.every((f) => {
      const covered = f.libraryId !== undefined
        ? (libraryId !== undefined && f.libraryId === libraryId)
        : insideFolder(key, f.key, this.platform);
      return !covered || !!unlocked?.has(f.id);
    });
  }

    private record(token: string | undefined, owner: string): Unlocked | null {
    if (!token) return null;
    const rec = this.unlocks.get(token);
    if (!rec) return null;
    if (rec.owner !== owner || this.now() - rec.lastUsed >= IDLE_MS) {
      if (rec.owner === owner) this.unlocks.delete(token);
      return null;
    }
    return rec;
  }

  private unlockedBy(token: string | undefined, owner: string, renew: boolean): ReadonlySet<number> {
    const rec = this.record(token, owner);
    if (!rec) return new Set();
    if (renew) rec.lastUsed = this.now();
    return rec.folders;
  }

  // ---- Unlocking ----------------------------------------------------------------------------

  /** Seconds a device must wait before entering another PIN, or 0. */
  retryAfter(owner: string): number {
    const t = this.now();
    const wait = Math.max(this.everyoneWaitsUntil, this.guesses.get(owner)?.until ?? 0) - t;
    return wait > 0 ? Math.ceil(wait / 1000) : 0;
  }

  /**
   * Opens every locked folder whose PIN this is, for this device only. Returns the unlock token to keep and how many
   * folders opened. A PIN that opens nothing counts toward the limits.
   */
  async unlock(pin: unknown, owner: string, token: string | undefined): Promise<{ token: string; opened: number }> {
    const wait = this.retryAfter(owner);
    if (wait) {
      throw new HttpError(429, `Too many wrong PINs. Try again in ${waitText(wait)}.`, 'PIN_PAUSED');
    }
    const value = checkPin(pin);
    const folders = [...this.folders];
    const matches = await Promise.all(folders.map((f) => pinMatches(value, f.hash)));
    // Checking takes a moment, in which a lock can go and another get its id.
    this.reloadIfChanged();
    const opened = folders.filter((f, i) => matches[i] && this.current(f)).map((f) => f.id);
    if (!opened.length) {
      this.wrongGuess(owner);
      throw new HttpError(403, 'That PIN doesn’t open any folder.', 'WRONG_PIN');
    }
    this.guesses.delete(owner);
    return { token: this.grant(owner, token, opened), opened: opened.length };
  }

  private grant(owner: string, token: string | undefined, ids: number[]) {
    const rec = this.record(token, owner);
    if (rec && token) {
      for (const id of ids) rec.folders.add(id);
      rec.lastUsed = this.now();
      return token;
    }
    for (const [old, r] of this.unlocks) if (this.now() - r.lastUsed >= IDLE_MS) this.unlocks.delete(old);
    const fresh = randomBytes(24).toString('base64url');
    this.unlocks.set(fresh, { owner, folders: new Set(ids), lastUsed: this.now() });
    return fresh;
  }

  private wrongGuess(owner: string) {
    const t = this.now();
    const g = this.guesses.get(owner) ?? { wrong: 0, until: 0 };
    g.wrong++;
    if (g.wrong >= FREE_GUESSES) g.until = t + Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** (g.wrong - FREE_GUESSES));
    this.guesses.set(owner, g);
    this.recentWrong = this.recentWrong.filter((at) => t - at < ALL_DEVICES_PAUSE_MS);
    this.recentWrong.push(t);
    if (this.recentWrong.length >= ALL_DEVICES_LIMIT) {
      this.recentWrong = [];
      this.everyoneWaitsUntil = t + ALL_DEVICES_PAUSE_MS;
      this.log('[lock] Too many wrong PINs: unlocking folders is paused for an hour on every device.');
    }
  }

  /** Whether every device is waiting after too many wrong PINs. */
  get pausedForEveryone() {
    return this.everyoneWaitsUntil > this.now();
  }

  /** Locks again what this device unlocked: one folder, or all of them. */
  lock(token: string | undefined, owner: string, id?: number) {
    const rec = this.record(token, owner);
    if (!rec || !token) return;
    if (id === undefined) this.unlocks.delete(token);
    else rec.folders.delete(id);
  }

  /** Ends every device's unlock, for a device that's unpaired. */
  forgetOwner(owner: string) {
    for (const [token, rec] of this.unlocks) if (rec.owner === owner) this.unlocks.delete(token);
  }

  /** Folders the current device has unlocked: the only ones it can see in the list, change or remove. */
  unlockedFolders(token: string | undefined, owner: string): LockedFolder[] {
    const rec = this.record(token, owner);
    if (!rec) return [];
    return this.folders.filter((f) => rec.folders.has(f.id)).map(({ id, path: p, name, addedAt }) => ({ id, path: p, name, addedAt }));
  }

  /** Number of locked folders currently hidden from this device (count only — never names or paths). */
  lockedCount(token: string | undefined, owner: string): number {
    this.reloadIfChanged();
    if (!this.folders.length) return 0;
    const unlocked = this.record(token, owner)?.folders;
    let hidden = 0;
    for (const f of this.folders) if (!unlocked?.has(f.id)) hidden++;
    return hidden;
  }

  /** Seconds until this device's unlock ends unless it's used, or null when nothing is unlocked. */
  expiresIn(token: string | undefined, owner: string): number | null {
    const rec = this.record(token, owner);
    if (!rec || !rec.folders.size) return null;
    return Math.max(0, Math.ceil((rec.lastUsed + IDLE_MS - this.now()) / 1000));
  }

  // ---- Locked folders -----------------------------------------------------------------------

  isRootFolder(folder: string): boolean {
    const windows = this.platform === 'win32';
    const format = windows ? path.win32 : path.posix;
    const normalized = format.normalize(windows ? folder.replaceAll('/', '\\') : folder);
    return !format.isAbsolute(normalized) || format.parse(normalized).root === normalized;
  }

  /** Locks a folder (or a single file) with its own PIN. Nothing on disk changes. */
  async add(folder: string, pin: unknown): Promise<LockedFolder> {
    const value = checkPin(pin);
    const windows = this.platform === 'win32';
    const format = windows ? path.win32 : path.posix;
    const normalized = format.normalize(windows ? folder.replaceAll('/', '\\') : folder);
    if (!format.isAbsolute(normalized)) throw new HttpError(400, 'Choose a folder in a library.');
    if (format.parse(normalized).root === normalized) throw new HttpError(400, 'A whole drive can’t be locked. Choose a folder on it.');
    const key = folderKey(folder, this.platform);
    if (this.folders.some((f) => f.key === key)) throw new HttpError(409, 'That folder is already locked.');
    const hash = await hashPin(value);
    const res = this.db.prepare('INSERT INTO locked_folders (path, path_key, pin_hash, added_at) VALUES (?, ?, ?, ?)')
      .run(folder, key, hash, this.now());
    this.load();
    const added = this.folders.find((f) => f.id === Number(res.lastInsertRowid))!;
    return { id: added.id, path: added.path, name: added.name, addedAt: added.addedAt };
  }

  /** Locks several folders at once with the same PIN (for a multi-folder library). */
  async addMany(folders: string[], pin: unknown): Promise<LockedFolder[]> {
    const value = checkPin(pin);
    const windows = this.platform === 'win32';
    const format = windows ? path.win32 : path.posix;
    const unique: { folder: string; key: string }[] = [];
    const seen = new Set<string>();
    for (const folder of folders) {
      const normalized = format.normalize(windows ? folder.replaceAll('/', '\\') : folder);
      if (!format.isAbsolute(normalized)) throw new HttpError(400, 'Choose a folder in a library.');
      if (format.parse(normalized).root === normalized) throw new HttpError(400, 'A whole drive can’t be locked. Choose a folder on it.');
      const key = folderKey(folder, this.platform);
      if (seen.has(key) || this.folders.some((f) => f.key === key)) continue;
      seen.add(key);
      unique.push({ folder, key });
    }
    if (!unique.length) throw new HttpError(409, 'That library is already locked.');
    const hashes = await Promise.all(unique.map(() => hashPin(value)));
    const addedIds: number[] = [];
    const at = this.now();
    const insert = this.db.prepare('INSERT INTO locked_folders (path, path_key, pin_hash, added_at) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < unique.length; i++) {
      const res = insert.run(unique[i].folder, unique[i].key, hashes[i], at);
      addedIds.push(Number(res.lastInsertRowid));
    }
    this.load();
    return addedIds.map((id) => {
      const f = this.folders.find((row) => row.id === id)!;
      return { id: f.id, path: f.path, name: f.name, addedAt: f.addedAt };
    });
  }

  /** Locks a library as a whole (for whole-computer libraries that have no specific folders). */
  async addLibrary(libraryId: number, pin: unknown): Promise<LockedFolder> {
    const value = checkPin(pin);
    const key = libraryLockKey(libraryId);
    if (this.folders.some((f) => f.key === key)) throw new HttpError(409, 'That library is already locked.');
    const hash = await hashPin(value);
    const res = this.db.prepare('INSERT INTO locked_folders (path, path_key, pin_hash, added_at) VALUES (?, ?, ?, ?)')
      .run(key, key, hash, this.now());
    this.load();
    const added = this.folders.find((f) => f.id === Number(res.lastInsertRowid))!;
    return { id: added.id, path: added.path, name: added.name, addedAt: added.addedAt };
  }

  removeLibrary(libraryId: number) {
    const key = libraryLockKey(libraryId);
    const found = this.folders.find((f) => f.key === key);
    if (found) this.remove(found.id);
  }

  /** Lock IDs covering a library (either its whole-library lock or all of its folder paths). */
  libraryLockIds(libraryId: number, paths: string[]): number[] {
    const ids: number[] = [];
    for (const f of this.folders) {
      if (f.libraryId === libraryId) ids.push(f.id);
    }
    if (paths.length) {
      const folderLocks = paths.map((p) => {
        const key = folderKey(p, this.platform);
        return this.folders.find((f) => f.libraryId === undefined && insideFolder(key, f.key, this.platform));
      });
      if (folderLocks.every(Boolean)) {
        for (const f of folderLocks) if (f && !ids.includes(f.id)) ids.push(f.id);
      }
    }
    return ids;
  }

  async changePin(id: number, pin: unknown) {
    const hash = await hashPin(checkPin(pin));
    this.db.prepare('UPDATE locked_folders SET pin_hash = ? WHERE id = ?').run(hash, id);
    for (const f of this.folders) if (f.id === id) f.hash = hash; // The same lock, so it stays open where it is.
    this.load();
  }

  remove(id: number) {
    this.db.prepare('DELETE FROM locked_folders WHERE id = ?').run(id);
    this.load();
  }

  /** For a forgotten PIN, on the computer running Rubicon: removes the lock on this exact folder. */
  removePath(folder: string): boolean {
    const key = folderKey(folder, this.platform);
    const found = this.folders.find((f) => f.key === key);
    if (!found) return false;
    this.remove(found.id);
    return true;
  }

  /** Whether `folder` is locked itself, for a request that may see it. */
  isLockedFolder(folder: string) {
    const key = folderKey(folder, this.platform);
    return this.folders.find((f) => f.key === key) ?? null;
  }

  /** Locked folders exist: requests then have their rows checked. */
  get any() {
    return this.folders.length > 0;
  }
}

function folderName(folder: string, platform: NodeJS.Platform) {
  return (platform === 'win32' ? path.win32 : path.posix).basename(folder) || folder;
}

function waitText(seconds: number) {
  if (seconds < 90) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minutes`;
}
