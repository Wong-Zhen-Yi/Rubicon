import { anything, array, body, boolean, flag, number, object, oneOf, nullable, optional, string, union, type Infer } from './schema.ts';

/** A device as it is introduced to itself. */
const deviceName = object({ id: number, name: string });

export const ok = object({ ok: oneOf(true) });

export const me = object({
  /** The request comes from the computer running the server. */
  local: boolean,
  /** This device may change libraries, settings and other devices, not only watch. Always true on the server's own computer. */
  canManage: boolean,
  device: nullable(deviceName),
  /** Only sent to the server's own computer: there is an address to put in a pairing link. */
  canPair: optional(boolean),
});

export const pairRequest = body({ reset: flag });

const pairingCode = {
  code: string,
  permanent: oneOf(true),
  expiresIn: oneOf(null),
  /** When a device last used this code, in milliseconds. It goes up each time. */
  pairedAt: nullable(number),
  device: nullable(string),
};
const link = { label: string, url: string };
/** The code with QR codes to show on a page. `svg` is markup the server made; clients may insert it as it is. */
export const webPairingCode = object({ ...pairingCode, links: array(object({ ...link, svg: string })) });
/** The code with QR codes as rows of text, for the Windows tray app to draw. */
export const trayPairingCode = object({ ...pairingCode, links: array(object({ ...link, rows: array(string) })) });

export const pairingStatus = union(
  object({ status: oneOf('waiting', 'expired') }),
  object({ status: oneOf('paired'), device: nullable(string), pairedAt: number }),
);

/** `code` is left to src/pairing.ts, so that every wrong guess counts towards its limit. */
export const redeemRequest = body({ code: anything });
/** The device's token is only ever sent as a cookie, never here. */
export const redeemed = object({ device: deviceName });

/** Times are in seconds. */
export const devices = array(object({ id: number, name: string, pairedAt: number, lastSeen: number, canManage: boolean, current: boolean }));
export const devicePermission = body({ canManage: boolean });

export type PairingStatus = Infer<typeof pairingStatus>;
