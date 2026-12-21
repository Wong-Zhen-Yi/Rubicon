# PIN-Locked Folders Plan

**Goal:** Hide chosen folders inside Rubicon behind a 6-digit PIN. Until someone enters the PIN on a device, nothing in a locked folder shows on that device: no titles, thumbnails, streams, search results, Home shelves or Continue watching.

**Not the goal:** protecting the files themselves. Rubicon never touches the real folder: no permission changes, encryption, renaming, moving or hidden attributes. The files stay exactly as they are, and other programs see them as before. The lock is Rubicon's own setting, kept in `library.db`. The plan says this in Settings too, so nobody mistakes it for disk security.

## Decisions (confirmed)

1. **A PIN for each folder.** A PIN opens only the folders locked with it.
2. **Unlocking lasts** until the device is idle for 15 minutes, "Lock now" is pressed, the browser closes or the server restarts. Each device unlocks on its own.
3. **Locked folders are hidden entirely.**
4. **Paired phones can unlock with the PIN**, and unlocking on a phone doesn't unlock the desktop app.

## Design

- **What can be locked:** any folder inside a library: a movie folder, a show, a season, a photo album or a 3D model folder, and everything under it. It's chosen from the folder's page ("Lock this folder") or in Settings → Locked folders.
- **Storage:** a new table `locked_folders(id, path, path_key, pin_hash, added_at)`, where each folder keeps a scrypt hash, with salt, of its own PIN. The PIN itself is never stored, logged or sent back. A lock is matched by path rather than library, so a folder in two libraries is hidden in both.
- **Unlocking:** `POST /api/lock/unlock {pin}` checks the PIN against every locked folder, in constant time, and opens each one it matches. On success the server keeps an unlock record in memory and gives the device an HttpOnly, SameSite=Strict `rubicon_unlock` cookie that names it. The record lasts 15 minutes and is renewed by use. `POST /api/lock/lock` ends it. A server restart locks everything again.
- **Guessing:** 5 wrong PINs pause that device for 30 seconds, and the pause doubles after each further wrong PIN. 20 wrong PINs from any device pause unlocking for everyone for an hour, and Activity notes it.
- **Hiding, enforced on the server:** one function, `hiddenFor(ctx)`, gives the locked paths a request may not see. The catalog filters on it through a SQLite function, `is_locked(path)`, applied to every list query: library pages, albums, All Photos and All Models, Home, search, Continue watching, Watchlist and library counts. Routes that take an id (items, series, photos, models, images, thumbnails, streams, subtitles, sidecar files, downloads) answer **404**, never 403, so they don't reveal that a locked item exists. Scan status and `/api/fs` replace locked paths with "Locked folder".
- **Caching:** anything from a locked folder is sent with `Cache-Control: no-store`, so it isn't left in the browser's cache after the folder locks again. Server-side caches (thumbnails, subtitles) stay on disk as they do now. The Settings page notes that someone with access to the computer can still see them there.
- **Scans** go on as before, so locked folders stay up to date. A locked folder whose files disappear keeps its lock, so a drive that's plugged back in doesn't come back unlocked.
- **Forgotten PIN:** only on the computer running Rubicon (`ctx.local`), after a confirmation, the lock can be removed from a folder whose path is typed in. Locked folders aren't listed anywhere, so the path is the proof of knowing it. A paired phone can't do this. Anyone who can run the code in the repo can also remove every lock, or one folder's, with `npm run reset-locks`, which a running server picks up on its next request.
- **Web app:** a PIN pad (six boxes, numeric keyboard, pasting allowed) in a dialog. An "Unlock" entry in the rail opens it, and becomes "Lock now" while a folder is unlocked. A new lock asks for its PIN twice. Settings → Locked folders lists only the folders this device has unlocked, to lock again, change the PIN of, or remove the lock from. When a page's folder locks while it's open, the app goes back to Home and the player or viewer closes.
- **CLI harness:** `cli-anything-rubicon` gets `lock status|unlock|lock` and follows the same rules, because it uses the same API.

## Tasks

1. Database migration: the `locked_folders` table and PIN record. `src/lock.ts`: hashing, unlock records, guess limits and the path matcher (case-insensitive on Windows and macOS, by whole folder: `/a/b` doesn't match `/a/bc`).
2. Filtering: `is_locked()` registered on the database, and the catalog's list queries routed through it. The id routes check the item's path, through one helper in `media.ts`.
3. API: `/api/lock/*` routes and contracts, plus the `no-store` headers.
4. Web: PIN dialog, rail entry, Settings page, "Lock this folder" on folder pages, and closing open pages when a folder locks.
5. Docs: README, architecture, and the plain statement that disk files aren't changed.

## Tests (made-up libraries only)

- **The disk is untouched:** a locked folder's files keep the same content hash, mode, mtime and name before locking, while locked and after unlocking.
- **Nothing leaks:** a sweep calls every catalog and media route while locked and checks that no response holds a locked name, path or id. Then it checks the same routes do show them after unlocking. This also catches routes added later.
- **PIN:** a wrong PIN, back-off timing, the global limit, expiry after idling, "Lock now", locked again after a restart, reset only from the local computer, and a PIN that is never in the database or logs.
- **Per device:** one device unlocking doesn't unlock another.
- **Browser** (desktop and phone): the PIN pad, folders appearing after unlocking, and closing the open viewer or player when the folder locks.

## Status

Done. Server: `src/lock.ts`, `visible()` and the lock functions in `src/catalog.ts`, the `/api/lock/*` routes in `src/api.ts` and `src/contracts/lock.ts`, and the request scope in `src/server.ts`. Web: `web/lock.js`, with the rail entry, the Lock buttons on movie, show and album pages, and Settings → Locked folders. CLI: `lock status|unlock|lock`. Tests: `test/lock.test.ts` (path matching, PIN limits, per-device and idle unlocks, the route sweep, disk unchanged, no PIN stored or logged, restart, reset, library edits), `test/lock-browser.test.ts` (desktop and phone), the contract test, and the CLI's end-to-end test.
