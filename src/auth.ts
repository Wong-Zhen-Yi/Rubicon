import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { now } from './db.ts';

// There are no accounts to sign in to. The computer running the server is trusted (see server.ts), and every
// other device is trusted once it has been paired by scanning a QR code. Everyone shares one household
// profile, so watch history follows you from the TV to your phone.

export interface User {
  id: number;
  username: string;
  is_admin: number;
}

export interface Device {
  id: number;
  name: string;
  pairedAt: number;
  lastSeen: number;
  /** May change libraries, settings and other devices, not only watch. Set on the computer running the server. */
  canManage: boolean;
}

interface SessionRow {
  id: number;
  device: string | null;
  created_at: number;
  last_seen: number;
  can_manage: number;
}

const SESSION_COLUMNS = 'rowid AS id, device, created_at, last_seen, can_manage';

const LAST_SEEN_THROTTLE_SECS = 60;

/**
 * What the server keeps instead of a device's token, in the database and in memory: whoever reads library.db or a
 * copy of it can't use it to sign in. Tokens are 32 random bytes, so a plain hash is enough.
 */
export function tokenKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function toDevice(r: SessionRow): Device {
  return { id: r.id, name: r.device ?? 'A device', pairedAt: r.created_at, lastSeen: r.last_seen, canManage: r.can_manage === 1 };
}

export class Auth {
  private db: DatabaseSync;
  /** The shared profile that owns watch history. Stored as a row in `users` so progress keeps its foreign key. */
  readonly household: User;
  /** Paired devices by tokenKey. */
  private cache = new Map<string, Device>();
  /** SQLite's cross-connection change counter, so external DB edits invalidate the cache. */
  private dataVersion = -1;
  private dataVersionStmt: ReturnType<DatabaseSync['prepare']>;
  private findSessionStmt: ReturnType<DatabaseSync['prepare']>;
  private touchSessionStmt: ReturnType<DatabaseSync['prepare']>;
  private deviceNameStmt: ReturnType<DatabaseSync['prepare']>;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.household = this.ensureHousehold();
    this.dataVersionStmt = db.prepare('PRAGMA data_version');
    this.findSessionStmt = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE token = ?`);
    this.touchSessionStmt = db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?');
    this.deviceNameStmt = db.prepare('SELECT device FROM sessions WHERE token = ?');
    this.syncDataVersion();
  }

  private syncDataVersion() {
    const { data_version: version } = this.dataVersionStmt.get() as { data_version: number };
    if (version !== this.dataVersion) {
      this.dataVersion = version;
      this.cache.clear();
    }
  }

  private ensureHousehold(): User {
    // Databases from before pairing may have accounts; the first administrator's history becomes the household's.
    const row = this.db.prepare('SELECT id, username FROM users ORDER BY is_admin DESC, id LIMIT 1').get() as
      | { id: number; username: string }
      | undefined;
    if (row) {
      this.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(row.id);
      return { id: row.id, username: row.username, is_admin: 1 };
    }
    // '!' is not a valid password hash, so nothing can ever sign in with it.
    const r = this.db
      .prepare("INSERT INTO users (username, password_hash, is_admin, created_at) VALUES ('household', '!', 1, ?)")
      .run(now());
    return { id: Number(r.lastInsertRowid), username: 'household', is_admin: 1 };
  }

  /** Records a newly paired device, which can watch, and returns the token it keeps in its cookie. */
  pairDevice(name: string): { token: string; device: Device } {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    const key = tokenKey(token);
    const r = this.db
      .prepare('INSERT INTO sessions (token, user_id, created_at, last_seen, device) VALUES (?, ?, ?, ?, ?)')
      .run(key, this.household.id, t, t, name);
    const device: Device = { id: Number(r.lastInsertRowid), name, pairedAt: t, lastSeen: t, canManage: false };
    this.cache.set(key, { ...device });
    return { token, device };
  }

  /** The paired device holding this token, if it is still paired. */
  deviceForToken(token: string | undefined): Device | null {
    return token ? this.deviceForKey(tokenKey(token)) : null;
  }

  /** As deviceForToken, for a session that kept the key. Never pass it anything a client sent. */
  deviceForKey(key: string): Device | null {
    this.syncDataVersion();
    let cached = this.cache.get(key);
    if (!cached) {
      const row = this.findSessionStmt.get(key) as SessionRow | undefined;
      if (!row) return null;
      cached = toDevice(row);
      this.cache.set(key, cached);
    }
    // A paired device stays paired until it is removed in Settings → Devices, however long it goes unused.
    const t = now();
    if (t - cached.lastSeen >= LAST_SEEN_THROTTLE_SECS) {
      this.touchSessionStmt.run(t, key);
      cached.lastSeen = t;
    }
    return { ...cached, lastSeen: Math.max(cached.lastSeen, t) };
  }

  /** Displaying an open session must not update a device's last-seen time. */
  deviceName(key: string) {
    this.syncDataVersion();
    const cached = this.cache.get(key);
    if (cached) return cached.name;
    const row = this.deviceNameStmt.get(key);
    return typeof row?.device === 'string' ? row.device : 'Paired device';
  }

  devices(): Device[] {
    const rows = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY last_seen DESC`)
      .all() as unknown as SessionRow[];
    return rows.map(toDevice);
  }

  /** Lets a paired device manage the server, or only watch. Returns whether the device is paired. */
  setCanManage(id: number, canManage: boolean): boolean {
    const found = this.db.prepare('UPDATE sessions SET can_manage = ? WHERE rowid = ?').run(canManage ? 1 : 0, id).changes > 0;
    this.cache.clear();
    return found;
  }

  /** Unpairs a device and returns its key, to end what it still has open. */
  removeDevice(id: number): string | null {
    const row = this.db.prepare('SELECT token FROM sessions WHERE rowid = ?').get(id) as { token: string } | undefined;
    if (!row) return null;
    this.db.prepare('DELETE FROM sessions WHERE rowid = ?').run(id);
    this.cache.delete(row.token);
    return row.token;
  }

  forget(key: string) {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(key);
    this.cache.delete(key);
  }
}
