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
}

const LAST_SEEN_THROTTLE_SECS = 60;

function tokenKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class Auth {
  private db: DatabaseSync;
  /** The shared profile that owns watch history. Stored as a row in `users` so progress keeps its foreign key. */
  readonly household: User;
  /** Paired devices cached by SHA-256 hash of their session token. */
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
    this.findSessionStmt = db.prepare('SELECT rowid AS id, device, created_at, last_seen FROM sessions WHERE token = ?');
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

  /** Records a newly paired device and returns the token it keeps in its cookie. */
  pairDevice(name: string): { token: string; device: Device } {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    const r = this.db
      .prepare('INSERT INTO sessions (token, user_id, created_at, last_seen, device) VALUES (?, ?, ?, ?, ?)')
      .run(token, this.household.id, t, t, name);
    const device: Device = { id: Number(r.lastInsertRowid), name, pairedAt: t, lastSeen: t };
    this.cache.set(tokenKey(token), { ...device });
    return { token, device };
  }

  /** The paired device holding this token, if it is still paired. */
  deviceForToken(token: string | undefined): Device | null {
    if (!token) return null;
    this.syncDataVersion();
    const key = tokenKey(token);
    let cached = this.cache.get(key);
    if (!cached) {
      const row = this.findSessionStmt.get(token) as { id: number; device: string | null; created_at: number; last_seen: number } | undefined;
      if (!row) return null;
      cached = { id: row.id, name: row.device ?? 'A device', pairedAt: row.created_at, lastSeen: row.last_seen };
      this.cache.set(key, cached);
    }
    // A paired device stays paired until it is removed in Settings → Devices, however long it goes unused.
    const t = now();
    if (t - cached.lastSeen >= LAST_SEEN_THROTTLE_SECS) {
      this.touchSessionStmt.run(t, token);
      cached.lastSeen = t;
    }
    return { ...cached, lastSeen: Math.max(cached.lastSeen, t) };
  }

  /** Displaying an open session must not update a device's last-seen time. */
  deviceName(token: string) {
    this.syncDataVersion();
    const cached = this.cache.get(tokenKey(token));
    if (cached) return cached.name;
    const row = this.deviceNameStmt.get(token);
    return typeof row?.device === 'string' ? row.device : 'Paired device';
  }

  devices(): Device[] {
    const rows = this.db
      .prepare('SELECT rowid AS id, device, created_at, last_seen FROM sessions ORDER BY last_seen DESC')
      .all() as { id: number; device: string | null; created_at: number; last_seen: number }[];
    return rows.map((r) => ({ id: r.id, name: r.device ?? 'A device', pairedAt: r.created_at, lastSeen: r.last_seen }));
  }

  removeDevice(id: number): string | null {
    const row = this.db.prepare('SELECT token FROM sessions WHERE rowid = ?').get(id) as { token: string } | undefined;
    if (!row) return null;
    this.db.prepare('DELETE FROM sessions WHERE rowid = ?').run(id);
    this.cache.delete(tokenKey(row.token));
    return row.token;
  }

  forget(token: string) {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    this.cache.delete(tokenKey(token));
  }
}
