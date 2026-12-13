import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http.ts';

// Pairing is the only way into the server from another device: the computer running it shows a permanent
// QR code, link and manual code, and each device that uses it is remembered. The active code is persisted
// in SQLite so saved links keep working across restarts until explicitly replaced.

// No 0/O, 1/I/L or U, so a code read off the screen can't be mistyped into a different valid one.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8; // 30^8 ≈ 6.6e11 codes.
// Wrong guesses allowed per minute across all clients, so codes can't be found by brute force.
const MAX_FAILURES_PER_MINUTE = 30;

export interface PairingCode {
  code: string;
  createdAt: number;
  pairedAt: number | null;
  device: string | null;
}

export class Pairing {
  private db: DatabaseSync | null;
  private active: PairingCode | null = null;
  private failures: number[] = [];

  constructor(db?: DatabaseSync) {
    this.db = db ?? null;
    if (this.db) {
      const row = this.db
        .prepare('SELECT code, created_at, paired_at, device FROM pairing_codes ORDER BY created_at DESC LIMIT 1')
        .get() as { code: string; created_at: number; paired_at: number | null; device: string | null } | undefined;
      if (row) {
        this.active = {
          code: row.code,
          createdAt: row.created_at,
          pairedAt: row.paired_at,
          device: row.device,
        };
      }
    }
  }

  /** Returns the current permanent pairing code, creating one if none exists yet. */
  current(): PairingCode {
    return this.active ?? this.rotate();
  }

  create(): PairingCode {
    return this.current();
  }

  /** Replaces the permanent pairing code with a fresh one, invalidating the previous link. */
  rotate(): PairingCode {
    const previous = this.active?.code ?? null;
    let code: string;
    do {
      code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
    } while (code === previous);
    const entry: PairingCode = { code, createdAt: Date.now(), pairedAt: null, device: null };
    if (this.db) {
      this.db.prepare('DELETE FROM pairing_codes').run();
      this.db
        .prepare('INSERT INTO pairing_codes (code, created_at, paired_at, device) VALUES (?, ?, NULL, NULL)')
        .run(entry.code, entry.createdAt);
    }
    this.active = entry;
    return entry;
  }

  /** Lets the pairing screen show the most recently paired device. */
  find(code: string): PairingCode | null {
    return this.active && this.active.code === normalize(code) ? this.active : null;
  }

  cancel(code: string) {
    if (!this.active || this.active.code !== normalize(code)) return;
    if (this.db) this.db.prepare('DELETE FROM pairing_codes WHERE code = ?').run(this.active.code);
    this.active = null;
  }

  /**
   * Rate-limits and checks a code without recording a pairing. Used by the headless server so a
   * wrong redeem probe never loads the library stack.
   */
  assertRedeemable(input: unknown): void {
    const t = Date.now();
    this.failures = this.failures.filter((f) => t - f < 60_000);
    if (this.failures.length >= MAX_FAILURES_PER_MINUTE) {
      throw new HttpError(429, 'Too many wrong codes. Wait a minute and try again.');
    }
    const code = typeof input === 'string' ? normalize(input) : '';
    if (!this.active || this.active.code !== code) {
      this.failures.push(t);
      throw new HttpError(
        400,
        'That pairing code is invalid or was replaced. Check the pairing link on the server and try again.',
        'INVITE_INVALID',
      );
    }
  }

  /** Records a pairing and returns the device name. Throws if the code is invalid. */
  redeem(input: unknown, userAgent: string | undefined): string {
    this.assertRedeemable(input);
    const t = Date.now();
    this.active!.pairedAt = Math.max(t, (this.active!.pairedAt ?? 0) + 1);
    this.active!.device = deviceName(userAgent);
    if (this.db) {
      this.db
        .prepare('UPDATE pairing_codes SET paired_at = ?, device = ? WHERE code = ?')
        .run(this.active!.pairedAt, this.active!.device, this.active!.code);
    }
    return this.active!.device;
  }
}

/** Accepts codes typed in any case, with or without the dash or spaces. */
export function normalize(input: string): string {
  return input.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

/** "ABCD-EFGH", as shown to people. */
export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A short description such as "Safari on iPhone", from a User-Agent header. */
export function deviceName(ua: string | undefined): string {
  if (!ua) return 'A device';
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
    : /CrOS/.test(ua) ? 'Chromebook'
    : /Linux/.test(ua) ? 'Linux'
    : null;
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome|CriOS/.test(ua) ? 'Chrome'
    : /Safari/.test(ua) ? 'Safari'
    : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'A device';
}
