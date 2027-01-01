import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError, parseCookies, type Viewer } from './http.ts';
import { isPrivate, isTailnetPeer, networkAddresses, tailscaleAddresses } from './network.ts';
import { qrSvg } from './qr.ts';

export const DEVICE_COOKIE = 'rubicon_video_device';
export const INVITE_SECONDS = 600;
const DEVICE_AGE = 365 * 86400;
const token = () => randomBytes(24).toString('base64url');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const loopback = (text: string) => text === '::1' || (net.isIPv4(text) && text.startsWith('127.'));

type Device = { id: number; name: string; added: number; expires: number };

export class Access {
  private db: DatabaseSync;
  private now: () => number;
  private invite: { digest: Buffer; expires: number } | null = null;

  constructor(db: DatabaseSync, now = Date.now) {
    this.db = db;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, digest TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL, added INTEGER NOT NULL, expires INTEGER NOT NULL
      );
    `);
  }

  /** Only hosts assigned to this server may be used as HTTP origins. */
  authority(req: IncomingMessage, port: number) {
    const remote = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const local = (req.socket.localAddress ?? '').replace(/^::ffff:/, '');
    const allowed = loopback(remote) || (net.isIPv4(remote) && isPrivate(remote))
      || (isTailnetPeer(remote) && tailscaleAddresses().has(local));
    if (!allowed) throw new HttpError(403, 'Rubicon is available on your private network.');
    const host = req.headers.host?.toLowerCase();
    if (!host) throw new HttpError(400, 'The server address is missing.');
    const hosts = new Set(['localhost', '127.0.0.1', '[::1]', local]);
    if (![...hosts].some((name) => host === (port === 80 ? name : name + ':' + port))) {
      throw new HttpError(403, 'Open Rubicon using its local network address.');
    }
    const adminHost = ['localhost', '127.0.0.1', '[::1]'].some((name) =>
      host === (port === 80 ? name : name + ':' + port));
    return { origin: 'http://' + host, local: adminHost && loopback(remote) && loopback(local)
      && !req.headers.forwarded && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host'] };
  }

  viewer(req: IncomingMessage, local: boolean): Viewer {
    if (local) return { local: true, device: null, owner: 'local' };
    const supplied = parseCookies(req.headers.cookie)[DEVICE_COOKIE];
    const device = /^[A-Za-z0-9_-]{32}$/.test(supplied ?? '')
      ? this.db.prepare('SELECT id FROM devices WHERE digest=? AND expires>?').get(hash(supplied), this.now())
      : null;
    const id = device ? Number(device.id) : null;
    return { local: false, device: id, owner: id === null ? 'guest' : 'device:' + id };
  }

  links(port: number, bound: string) {
    const addresses = networkAddresses().filter(({ address }) =>
      (bound === '0.0.0.0' || bound === '::' || bound === address)
      && (isPrivate(address) || tailscaleAddresses().has(address)));
    if (!addresses.length) {
      this.invite = null;
      return { links: [], expires: 0 };
    }
    const code = token();
    const expires = this.now() + INVITE_SECONDS * 1000;
    this.invite = { digest: Buffer.from(hash(code), 'hex'), expires };
    return {
      expires,
      links: addresses.map(({ address, label }) => {
        const url = 'http://' + address + (port === 80 ? '' : ':' + port) + '/pair#' + code;
        return { url, label, qr: qrSvg(url) };
      }),
    };
  }

  pairing() {
    return this.invite !== null && this.invite.expires > this.now();
  }

  redeem(code: string, label: string) {
    // Links carry 192 random bits, expire, and can be redeemed once.
    const invite = this.invite;
    if (!invite || invite.expires <= this.now() || !/^[A-Za-z0-9_-]{32}$/.test(code)
      || !timingSafeEqual(invite.digest, Buffer.from(hash(code), 'hex'))) {
      throw new HttpError(403, 'This pairing link has expired or has already been used.', 'INVITE_INVALID');
    }
    const secret = token();
    const now = this.now();
    this.db.prepare('INSERT INTO devices(digest,name,added,expires) VALUES (?,?,?,?)')
      .run(hash(secret), label.trim().slice(0, 60) || 'Phone', now, now + DEVICE_AGE * 1000);
    this.invite = null;
    return DEVICE_COOKIE + '=' + secret + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + DEVICE_AGE;
  }

  devices() {
    return this.db.prepare('SELECT id,name,added,expires FROM devices WHERE expires>? ORDER BY id DESC')
      .all(this.now()) as Device[];
  }

  active(id: number) {
    return Boolean(this.db.prepare('SELECT 1 FROM devices WHERE id=? AND expires>?').get(id, this.now()));
  }

  revoke(id: number) {
    this.db.prepare('DELETE FROM devices WHERE id=?').run(id);
  }
}
