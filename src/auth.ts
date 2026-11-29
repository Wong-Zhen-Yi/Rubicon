import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { now } from './db.ts';
import { HttpError } from './http.ts';

export interface User {
  id: number;
  username: string;
  is_admin: number;
}

const SESSION_TTL = 60 * 60 * 24 * 90; // 90 days since last use

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltB64, keyB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(actual, expected);
}

export function validateCredentials(username: unknown, password: unknown): { username: string; password: string } {
  if (typeof username !== 'string' || !/^[\w.@-]{1,64}$/.test(username.trim())) {
    throw new HttpError(400, 'Usernames use letters, numbers, dots, dashes, underscores or @, up to 64 characters.');
  }
  if (typeof password !== 'string' || password.length < 6) throw new HttpError(400, 'Passwords need at least 6 characters.');
  return { username: username.trim(), password };
}

export class Auth {
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  userCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  }

  createUser(username: string, password: string, isAdmin: boolean): User {
    const r = this.db
      .prepare('INSERT INTO users (username, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?)')
      .run(username, hashPassword(password), isAdmin ? 1 : 0, now());
    return { id: Number(r.lastInsertRowid), username, is_admin: isAdmin ? 1 : 0 };
  }

  setPassword(userId: number, password: string) {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), userId);
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  login(username: string, password: string): { token: string; user: User } | null {
    const row = this.db.prepare('SELECT id, username, is_admin, password_hash FROM users WHERE username = ?').get(username) as
      | (User & { password_hash: string })
      | undefined;
    // Hash even for unknown users so response time does not reveal which usernames exist.
    const ok = verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    this.db.prepare('INSERT INTO sessions (token, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)').run(token, row.id, t, t);
    return { token, user: { id: row.id, username: row.username, is_admin: row.is_admin } };
  }

  logout(token: string) {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }

  userForToken(token: string | undefined): User | null {
    if (!token) return null;
    const row = this.db
      .prepare(
        `SELECT u.id, u.username, u.is_admin, s.last_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`,
      )
      .get(token) as (User & { last_seen: number }) | undefined;
    if (!row) return null;
    const t = now();
    if (t - row.last_seen > SESSION_TTL) {
      this.logout(token);
      return null;
    }
    if (t - row.last_seen > 300) this.db.prepare('UPDATE sessions SET last_seen = ? WHERE token = ?').run(t, token);
    return { id: row.id, username: row.username, is_admin: row.is_admin };
  }
}

const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));
