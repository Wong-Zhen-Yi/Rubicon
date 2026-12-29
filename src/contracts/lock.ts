// Folders locked with a PIN (src/lock.ts). A device only ever hears about folders it has unlocked itself.
import { anything, array, body, boolean, maybe, nullable, number, numeric, object, optional, string, type Infer } from './schema.ts';

/** `path` is only sent to the computer running Rubicon. */
export const lockedFolder = object({ id: number, name: string, path: optional(string), addedAt: number });

export const lockStatus = object({
  /** The locked folders this device has unlocked. */
  unlocked: array(lockedFolder),
  /** Number of locked folders currently hidden from this device (0 for watch-only devices and agents). */
  lockedCount: number,
  /** Seconds until they lock again unless the device is used, or null when none is unlocked. */
  expiresIn: nullable(number),
  /** Seconds this device must wait before entering another PIN, or 0. */
  retryAfter: number,
  /** Too many wrong PINs from all devices together: nobody can unlock for a while. */
  pausedForEveryone: boolean,
  /** Only the computer running Rubicon can remove a lock whose PIN is forgotten. */
  canReset: boolean,
});

/** `pin` is checked by src/lock.ts, so that a malformed one gets the same answer as a wrong one. */
export const unlockRequest = body({ pin: anything });
export const unlocked = object({ opened: number });

/** Leave out `id` and `library` to lock everything this device unlocked. */
export const lockRequest = body({ id: maybe(numeric), library: maybe(numeric) });

/**
 * What to lock, with its new PIN: a movie or episode (its folder, or the file when the folder is a library's own),
 * a show, an album, an entire library, or any server folder by path.
 */
export const addLockRequest = body({
  pin: anything,
  item: maybe(numeric),
  series: maybe(numeric),
  album: maybe(numeric),
  library: maybe(numeric),
  path: maybe(string),
});

export const changePinRequest = body({ pin: anything });

export const resetRequest = body({ path: string });
export const resetResult = object({ removed: boolean });

export type LockStatus = Infer<typeof lockStatus>;
