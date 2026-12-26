import net from 'node:net';
import type { PairingStatus } from '../contracts/index.ts';
import { HttpError, parseCookies, type Ctx, type Router } from '../http.ts';
import { isLoopbackHost, isPairingAddress, networkAddresses } from '../network.ts';
import { formatCode, type PairingCode } from '../pairing.ts';
import { qrRows, qrSvg } from '../qr.ts';
import { canManage, requireManager } from './access.ts';
import { intParam, requireLocal, route, type Deps } from './helpers.ts';

const SESSION_COOKIE = 'rubicon_session';
// Browsers cap cookies at 400 days, so GET /api/me renews it. The server keeps a device until it is removed.
const DEVICE_COOKIE_AGE = 60 * 60 * 24 * 400;

function sessionCookie(ctx: Ctx, token: string, maxAge: number) {
  // Behind an HTTPS reverse proxy, keep the browser from ever sending the cookie over plain HTTP.
  const secure = ctx.req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function pairingStatus(entry: PairingCode | null): PairingStatus {
  if (!entry) return { status: 'expired' };
  if (entry.pairedAt !== null) return { status: 'paired', device: entry.device, pairedAt: entry.pairedAt };
  return { status: 'waiting' };
}

/** Needs nothing of the library, so a headless server can pair a device without loading it. */
export function registerPairingRoutes(r: Router, d: Pick<Deps, 'auth' | 'pairing' | 'host'>, revoke: (token: string) => Promise<void>) {
  const { auth, pairing } = d;

  function pairingOut<Qr>(origins: { origin: string; label: string }[], reset: boolean, qr: (url: string) => Qr) {
    const entry = reset ? pairing.rotate() : pairing.current();
    return {
      code: formatCode(entry.code),
      permanent: true as const,
      expiresIn: null,
      pairedAt: entry.pairedAt,
      device: entry.device,
      links: origins.map(({ origin, label }) => {
        const url = `${origin}/#/pair/${entry.code}`;
        return { label, url, ...qr(url) };
      }),
    };
  }

  /** Prefer Tailscale for pairing, followed by the current address and other private/VPN addresses. */
  function pairingOrigins(ctx: Ctx): { origin: string; label: string }[] {
    const out: { origin: string; label: string }[] = [];
    const add = (origin: string, label: string) => {
      if (!out.some((o) => o.origin === origin)) out.push({ origin, label });
    };
    const port = ctx.req.socket.localPort;
    const bind = d.host;
    const allInterfaces = bind === '0.0.0.0' || bind === '::';
    // Never put a public IP on a permanent pairing QR/link.
    const addresses = isLoopbackHost(bind) ? [] : networkAddresses().filter((a) => isPairingAddress(a.address));
    const tailscale = addresses.find((a) => a.tailscale && (allInterfaces || a.address === bind));
    if (tailscale) add(`http://${tailscale.address}:${port}`, tailscale.label);

    const host = ctx.req.headers.host ?? '';
    const hostName = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (host && !isLoopbackHost(hostName)) {
      // IPv4/IPv6 Host: only private/CGNAT. Hostnames (MagicDNS, LAN DNS) stay allowed.
      if (net.isIP(hostName) === 0 || isPairingAddress(hostName)) {
        const proto = ctx.req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
        add(`${proto}://${host}`, 'The address you’re using now');
      }
    }
    if (allInterfaces) {
      for (const a of addresses) add(`http://${a.address}:${port}`, a.label);
    } else if (!isLoopbackHost(bind) && (net.isIP(bind) === 0 || isPairingAddress(bind))) {
      add(`http://${bind}:${port}`, 'This server');
    }
    return out;
  }

  // ---- Access: this computer is trusted; other devices pair by scanning a QR code ---------
  // canPair lets the splash skip POST /api/pair when no QR address exists (avoids a console 409).
  route(r, 'GET /api/me', (ctx) => {
    // The app asks on every start: renew the cookie so a paired browser never runs into the 400-day cap.
    // With an Authorization header, that is what identified the device, and the cookie may be anything.
    const cookies = parseCookies(ctx.req.headers.cookie);
    const cookie = cookies.rubicon_session ?? cookies.ovs_session;
    if (ctx.device && cookie && !ctx.req.headers.authorization) {
      ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, cookie, DEVICE_COOKIE_AGE));
    }
    return {
      local: ctx.local,
      canManage: canManage(ctx),
      device: ctx.device ? { id: ctx.device.id, name: ctx.device.name } : null,
      ...(ctx.local ? { canPair: pairingOrigins(ctx).length > 0 } : {}),
    };
  });

  /** Returns the permanent pairing link and QR code, or replaces it when `{ reset: true }` is sent. */
  route(r, 'POST /api/pair', async (ctx, body) => {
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
    const { reset } = await body();
    return pairingOut(origins, reset, (url) => ({ svg: qrSvg(url) }));
  });
  route(r, 'GET /api/pair/:code', (ctx) => {
    requireLocal(ctx);
    return pairingStatus(pairing.find(ctx.params.code));
  });
  route(r, 'DELETE /api/pair/:code', (ctx) => {
    requireLocal(ctx);
    pairing.cancel(ctx.params.code);
    return { ok: true };
  });

  /** Public: a new device sends the code from the QR link (or typed in) and is remembered from then on. */
  route(r, 'POST /api/pair/redeem', async (ctx, body) => {
    const { code } = await body();
    const name = pairing.redeem(code, ctx.req.headers['user-agent']);
    if (ctx.device && ctx.token) {
      auth.forget(ctx.token); // Pairing again replaces this browser's old entry.
      await revoke(ctx.token);
    }
    const { token, device } = auth.pairDevice(name);
    // It proved who it was with its old cookie, so it keeps what it was allowed to do.
    if (ctx.device?.canManage) auth.setCanManage(device.id, true);
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, token, DEVICE_COOKIE_AGE));
    // Session lives only in the HttpOnly cookie — never echo the token in JSON.
    return { device: { id: device.id, name: device.name } };
  });

  route(r, 'GET /api/devices', (ctx) => auth.devices().map((dev) => ({
    ...dev, canManage: dev.canManage === true, current: dev.id === ctx.device?.id,
  })));
  route(r, 'PUT /api/devices/:id', async (ctx, body) => {
    requireLocal(ctx, 'Choose what a device may do on the computer running Rubicon.');
    const { canManage: allowed } = await body();
    if (!auth.setCanManage(intParam(ctx, 'id'), allowed)) throw new HttpError(404, 'That device is not paired.');
    return { ok: true };
  });
  route(r, 'DELETE /api/devices/:id', async (ctx) => {
    const id = intParam(ctx, 'id');
    if (id !== ctx.device?.id) requireManager(ctx); // Any device can unpair itself.
    const removedToken = auth.removeDevice(id);
    if (!removedToken) throw new HttpError(404, 'That device is not paired.');
    await revoke(removedToken);
    return { ok: true };
  });
  /** Unpairs the browser making the request. */
  route(r, 'POST /api/devices/forget', async (ctx) => {
    if (ctx.device && ctx.token) {
      auth.forget(ctx.token);
      await revoke(ctx.token);
    }
    ctx.res.setHeader('Set-Cookie', sessionCookie(ctx, '', 0));
    return { ok: true };
  });

  // The Windows tray app authenticates with a per-run control token (checked in server.ts).
  route(r, 'POST /api/control/pair', async (ctx, body) => {
    const { reset } = await body();
    return pairingOut(pairingOrigins(ctx), reset, (url) => ({ rows: qrRows(url) }));
  });
  route(r, 'GET /api/control/pair/:code', (ctx) => pairingStatus(pairing.find(ctx.params.code)));
  route(r, 'DELETE /api/control/pair/:code', (ctx) => {
    pairing.cancel(ctx.params.code);
    return { ok: true };
  });
}
