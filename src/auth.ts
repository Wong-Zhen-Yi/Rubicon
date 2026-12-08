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

const DEVICE_TTL = 60 * 60 * 12; // A paired device is forgotten after 12 hours unused.

export class Auth {
  private db: DatabaseSync;
  /** The shared profile that owns watch history. Stored as a row in `users` so progress keeps its foreign key. */
  readonly household: User;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.household = this.ensureHousehold();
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
    return { token, device: { id: Number(r.lastInsertRowid), name, pairedAt: t, lastSeen: t } };
  }

  /** The paired device holding this token, if it is still paired. */
  deviceForToken(token: string | undefined): Device | null {
    if (!token) return null;
    const row = this.db
      .prepare('SELECT rowid AS id, device, created_at, last_seen FROM sessions WHERE token = ?')
      .get(token) as { id: number; device: string | null; created_at: number; last_seen: number } | undefined;
    if (!row) return null;
    const t = now();
    if (t - row.last_seen > DEVICE_TTL) {
      this.forget(token);
      return null;
    }
    if (t - row.last_seen > 300) this.db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?').run(t, token);
    return { id: row.id, name: row.device ?? 'A device', pairedAt: row.created_at, lastSeen: Math.max(row.last_seen, t) };
  }

  devices(): Device[] {
    const t = now();
    const rows = this.db
      .prepare('SELECT rowid AS id, device, created_at, last_seen FROM sessions ORDER BY last_seen DESC')
      .all() as { id: number; device: string | null; created_at: number; last_seen: number }[];
    const out: Device[] = [];
    for (const r of rows) {
      if (t - r.last_seen > DEVICE_TTL) {
        this.db.prepare('DELETE FROM sessions WHERE rowid = ?').run(r.id);
        continue;
      }
      out.push({ id: r.id, name: r.device ?? 'A device', pairedAt: r.created_at, lastSeen: r.last_seen });
    }
    return out;
  }

  removeDevice(id: number): string | null {
    const row = this.db.prepare('SELECT token FROM sessions WHERE rowid = ?').get(id) as { token: string } | undefined;
    if (!row) return null;
    this.db.prepare('DELETE FROM sessions WHERE rowid = ?').run(id);
    return row.token;
  }

  forget(token: string) {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }
}
