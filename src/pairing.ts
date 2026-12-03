import crypto from 'node:crypto';
import { HttpError } from './http.ts';

// Pairing is the only way into the server from another device: the computer running it shows a QR code
// (or the code itself), and each device that uses it is remembered. Codes stay in memory and can be
// reused for five minutes after creation. A restart clears them.

const TTL_MS = 5 * 60_000;
// The oldest active code is dropped when issuing a new one would exceed this limit.
const MAX_OPEN = 10;
// No 0/O, 1/I/L or U, so a code read off the screen can't be mistyped into a different valid one.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8; // 30^8 ≈ 6.6e11 codes.
// Wrong guesses allowed per minute across all clients, so codes can't be found by brute force.
const MAX_FAILURES_PER_MINUTE = 30;

export interface PairingCode {
  code: string;
  createdAt: number;
  expiresAt: number;
  pairedAt: number | null;
  device: string | null;
}

export class Pairing {
  private codes = new Map<string, PairingCode>();
  private failures: number[] = [];

  create(): PairingCode {
    this.prune();
    if (this.codes.size >= MAX_OPEN) this.codes.delete(this.codes.keys().next().value!);

    let code: string;
    do {
      code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
    } while (this.codes.has(code));
    const t = Date.now();
    const entry: PairingCode = { code, createdAt: t, expiresAt: t + TTL_MS, pairedAt: null, device: null };
    this.codes.set(code, entry);
    return entry;
  }

  /** Lets the pairing screen show the most recently paired device. */
  find(code: string): PairingCode | null {
    return this.codes.get(normalize(code)) ?? null;
  }

  cancel(code: string) {
    this.codes.delete(normalize(code));
  }

  /** Records a pairing and returns the device name. Throws if the code is invalid or expired. */
  redeem(input: unknown, userAgent: string | undefined): string {
    const t = Date.now();
    this.failures = this.failures.filter((f) => t - f < 60_000);
    if (this.failures.length >= MAX_FAILURES_PER_MINUTE) {
      throw new HttpError(429, 'Too many wrong codes. Wait a minute and try again.');
    }
    const entry = typeof input === 'string' ? this.codes.get(normalize(input)) : undefined;
    if (!entry || entry.expiresAt <= t) {
      this.failures.push(t);
      throw new HttpError(400, 'That pairing code is invalid or has expired. Show a new one and try again.');
    }
    entry.pairedAt = t;
    entry.device = deviceName(userAgent);
    return entry.device;
  }

  private prune() {
    const t = Date.now();
    for (const [code, c] of this.codes) {
      if (c.expiresAt <= t) this.codes.delete(code);
    }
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
