# Architecture

How Rubicon fits together. It began as an audit, made before the server had typed contracts, encoder adapters and live sync. Function names are given instead of line numbers, which go stale.

The server owns all state and every side effect: the SQLite database, the scan, ffmpeg, the HLS cache, photo thumbnails and model thumbnails and conversions. Clients are the browser app in `web/`, which the Electron window in `desktop/` also shows, and the pairing window of the Windows tray app in `tray/`. Nothing else talks to the API, apart from the test harness in `agent-harness/`.

## How a request is handled

`src/server.ts` creates the HTTP server. For each request it:

1. Serves `web/` for any path outside `/api/`. These files are public.
2. Refuses requests that a browser says came from another site (`Sec-Fetch-Site`), unless they carry a bearer token.
3. Works out who is asking. A request from this computer is **local**. Otherwise the `rubicon_session` cookie or a bearer token has to belong to a paired **device**. Either one gets the shared household profile.
4. Requires `X-Requested-With` on writes that don't use a bearer token.
5. Finds the route with `Router.match` (`src/http.ts`), calls the handler, and sends what it returns as JSON. Errors are always `{ "error": "message" }`.

Three kinds of route are exceptions to step 3:

- `POST /api/pair/redeem` is public, because it is how a device becomes paired.
- `/api/control/*` takes only the tray app's control token.
- `GET` on a playback session's media files works without a cookie, because phone media players leave cookies out. The 192-bit session ID in the URL stands in for it, and stops working when its device is unpaired.

`src/http.ts` has no routes of its own. It holds the router, the JSON and file responses (byte ranges, compression), and the handler for the web app's files.

With `--headless`, `src/server.ts` loads everything except pairing on the first trusted request. Modules imported by that step may then be newer on disk than the ones already in memory, so a lazily loaded module shouldn't depend on new exports from `server.ts`, `http.ts`, `auth.ts`, `pairing.ts`, `network.ts`, `config.ts` or `db.ts`.

## HTTP routes

All are registered in `registerRoutes` (`src/api.ts`).

### Contracts

`src/contracts/` describes the JSON that the pairing, playback and watch-state routes take and return. It imports nothing, so a client written in TypeScript can use the same files. `src/contracts/schema.ts` is the validator, and each schema in `pairing.ts` and `playback.ts` is also a TypeScript type.

`src/api.ts` registers those routes by their key in the contract table (`route('GET /api/devices', …)`). What a client sends is checked and cleaned up before the handler sees it: unknown fields are dropped, and a body of the wrong shape gets a 400. What the handler returns is checked before it is sent and has to match exactly. A missing, extra or mistyped field is a 500, and the log names the field but not its value.

To change one of these routes, change its schema and the shapes in `test/contracts.test.ts`, which are written out by hand so that changing a route and its schema together still fails. The library, settings and media-file routes have no contract yet.

### Pairing and devices

| Route | Who | Answer |
| --- | --- | --- |
| `GET /api/me` | anyone allowed in | whether the caller is local, its device, and (local only) whether pairing is possible |
| `POST /api/pair` | local | the permanent pairing code, links and SVG QR codes; `{ reset: true }` replaces it |
| `GET /api/pair/:code` | local | `waiting`, `paired` or `expired` |
| `DELETE /api/pair/:code` | local | cancels the code |
| `POST /api/pair/redeem` | public | pairs the caller and sets its cookie |
| `GET /api/devices` | anyone allowed in | paired devices |
| `DELETE /api/devices/:id` | anyone allowed in | unpairs a device and stops its streams |
| `POST /api/devices/forget` | anyone allowed in | unpairs the caller |
| `POST /api/control/pair`, `GET` and `DELETE /api/control/pair/:code` | tray app | as above, with QR codes as rows of text |

### Playback and watch state

| Route | Answer |
| --- | --- |
| `POST /api/items/:id/play` | starts a playback session: how to play it, and its URLs |
| `GET /api/play/:sid/status` | what the session is doing, for error messages |
| `GET /api/play/:sid/:file` | the media: `direct`, `stream`, `master.m3u8`, `index.m3u8`, `init.mp4`, `segNNNNN.m4s` |
| `DELETE /api/play/:sid` | ends the session |
| `GET /api/items/:id/plan`, `GET /api/items/:id/transcode`, `GET /api/items/:id/direct`, `GET` and `DELETE /api/hls/:sid…` | the older, cookie-only way to play, kept for scripts |
| `GET /api/items/:id/subtitles/:key` | a text subtitle track as WebVTT |
| `POST /api/items/:id/progress` | saves the position; 90% or more counts as watched |
| `POST /api/items/:id/watched`, `POST /api/series/:id/watched` | marks watched or unwatched |
| `GET /api/events` | a stream of watch-state changes (see [Live watch state](#live-watch-state)) |

### Library

| Route | Answer |
| --- | --- |
| `GET /api/libraries`, `GET /api/libraries/:id` | all libraries; everything in one library |
| `POST /api/libraries`, `PUT` and `DELETE /api/libraries/:id` | adds, changes or removes one |
| `GET /api/series/:id`, `GET /api/items/:id` | a show with its episodes; a movie or episode with its tracks and neighbours |
| `GET /api/home`, `GET /api/search` | the Home page; search results |
| `GET /api/items/:id/image`, `GET /api/series/:id/image` | artwork |
| `POST /api/libraries/:id/scan`, `POST` and `GET /api/scan` | starts a scan; its progress |
| `GET` and `POST /api/translate` | English titles: progress, start |

Only a local caller is sent an item's full path.

### Photos

| Route | Answer |
| --- | --- |
| `GET /api/libraries/:id` (a photos library) | `allPhotos` (count, cover, date range) and every album |
| `GET /api/libraries/:id/photos?offset=&limit=` | a page of All Photos, newest first |
| `GET /api/albums/:id?offset=&limit=` | an album and a page of its photos, oldest first |
| `GET /api/photos/:id?in=album\|all` | one photo, with its previous and next photo in that album or in All Photos |
| `GET /api/photos/:id/thumb?size=s\|m` | a JPEG thumbnail: short side up to 360 px, or long side up to 1600 px |
| `GET /api/photos/:id/full` | the picture: the file itself for formats browsers show, otherwise a converted JPEG; `?download=1` sends the original |

Pages hold at most 500 photos (200 when not asked). Only a local caller is sent a photo's full path.

### 3D models

| Route | Answer |
| --- | --- |
| `GET /api/libraries/:id` (a models library) | `allModels` (count, cover) and every album |
| `GET /api/libraries/:id/models?offset=&limit=` | a page of All Models, most recently changed first |
| `GET /api/albums/:id?offset=&limit=` | an album and a page of its `models`, by name (a photos album has `photos` instead) |
| `GET /api/models/:id?in=album\|all` | one model with its neighbours, `canView` (false for a Blender file with no Blender) and `hasThumb` |
| `GET /api/models/:id/files/<path>` | the model, or a buffer, material or picture it names, from its own folder only |
| `GET /api/models/:id/view.glb` | a Blender file converted to glTF by Blender |
| `GET` and `PUT /api/models/:id/thumb` | the thumbnail (404 until there is one); a browser sends one it drew as `image/jpeg`, at most 1 MB |
| `GET /api/models/:id/download` | the file itself, as an attachment |

### Locked folders

| Route | Answer |
| --- | --- |
| `GET /api/lock` | the locked folders this device has unlocked (with paths only for this computer), when they lock again, any wait after wrong PINs, and whether this caller may reset |
| `POST /api/lock/unlock` | `{ pin }`: opens every folder with that PIN for this device and sets the `rubicon_unlock` cookie; 403 for a wrong PIN, 429 while waiting |
| `POST /api/lock/lock` | `{ id? }`: locks one unlocked folder again, or all of them |
| `POST /api/lock/folders` | `{ pin, item \| series \| album \| path }`: locks a movie's folder (or the file, when it sits in a library's own folder), a show, an album, or, from this computer only, any folder |
| `PUT` and `DELETE /api/lock/folders/:id` | changes the PIN of, or removes, a folder this device has unlocked; 404 otherwise |
| `POST /api/lock/reset` | `{ path }`: this computer only, removes the lock on that exact folder without its PIN |

### Settings

| Route | Answer |
| --- | --- |
| `GET` and `PUT /api/settings` | config and system details. Settings that name a program can only be changed locally |
| `GET /api/upscale` | whether upscaling is on and possible |
| `GET /api/prefs`, `PUT /api/prefs/:key` | view choices shared by every device |
| `GET /api/fs` | the folder picker |

## Playback

`MediaService` in `src/media.ts` is what the routes call. It starts playback by asking each part in turn, and passes everything else on.

| File in `src/media/` | Job |
| --- | --- |
| `probe.ts` | Checks made at play time: whether the file can be read, and whether this computer can upscale |
| `decision.ts` | `decide` turns an item and what the client says it can play into one plan: play the file as it is, or which of video and audio to copy and which to convert, at what size and bitrate. It does no I/O |
| `sessions.ts` | `PlaySessions`: every playback in progress, and the HLS conversions behind them |
| `playlist.ts` | Rewrites ffmpeg's HLS playlist for Apple players and for streams whose start has been deleted |
| `transcoder.ts` | `Transcoder`: the limit on conversions at once, the encoder for each, and streaming MP4 or WebM straight to a response |
| `artwork.ts` | Subtitles, thumbnails and posters |

Files are probed with ffprobe when scanned, not when played: `src/scanner.ts` stores the streams in `items.probe_json`, and `mediaInfo` in `src/catalog.ts` reads them back.

A session's ffmpeg starts when its playlist is first asked for. After that `PlaySessions`:

- pauses ffmpeg when it gets 45 segments ahead of the player, and resumes it at 20. Not on Windows, which can't pause a process this way; there the cache limit alone holds it back
- deletes segments already watched
- keeps the whole cache within `maxHlsCacheBytes`, ending the largest session if it must
- stops sessions nobody has used for 45 minutes, or 4 hours for direct play

`PlaySessions` and the progressive stream share one `Transcoder`, so `maxTranscodes` covers both. Both retry a conversion that fails before producing anything: first without upscaling, then on the processor.

## Photos

A photos library keeps its pictures in the `photos` table and its folders in `albums`, apart from `items`, so playback, watch state, live events and search never meet a picture. Folders are albums; All Photos is a query, not a row.

`src/scanner.ts` scans a photos library with the same root checks, empty-folder guard and pruning as a video library, but walks it with `walkPhotos` and indexes one file at a time, resting between short bursts of work (`Pacer`). `src/photo-meta.ts` reads size, EXIF date, orientation and camera from file headers, and finds the JPEG preview inside camera RAW files; ffprobe runs, at low priority, only when it can't. A whole-computer library (`libraries.whole_computer`) gets its roots from `src/photo-roots.ts` at each scan, stays on each root's own disk, and skips the folders `computerFolderFilter` names. A whole-computer root that disappears keeps its photos.

`PhotoArt` (`src/media/photos.ts`) makes thumbnails and conversions when they are first asked for, two at a time at low priority, applying the EXIF orientation itself (`-noautorotate`) so every ffmpeg version gives the same result. It falls back to ImageMagick's `magick` when ffmpeg can't read a picture. Cached files are named by photo id and file time; after each scan, files of photos that are gone or changed are deleted.

Schema version 3 added photos libraries. SQLite can't change the `libraries.type` CHECK, so the migration rebuilds `libraries` with foreign keys off: with them on, dropping the table would cascade and delete every item, series and progress row. `test/photos-db.test.ts` guards this.

## 3D models

A models library keeps its files in the `models` table and its folders in the same `albums` table photos use. The scanner walks it like a photos library, with the same pacing and whole-computer roots, and reads only each file's first kilobyte (`looksLikeModel` in `src/model-meta.ts`) to leave out files that merely share an extension. Textures, buffers and `.mtl` files are not models and are never listed.

The browser does the drawing: `web/model-3d.js` loads three.js from `web/vendor/three.js`, a bundle built by `scripts/three/build.sh`, and the Draco decoder from `web/vendor/draco/`. The decoder runs WebAssembly in a `blob:` worker, so the Content-Security-Policy allows `'wasm-unsafe-eval'` and `worker-src blob:`. Loaders fetch a model from `/api/models/:id/files/<name>`, so the relative paths inside it resolve beside it. `findModelResource` serves only the model and files with a buffer, material or picture extension from the model's folder, refuses links that lead out of it, and falls back to the file name alone for textures named by a path on another computer.

`ModelArt` (`src/media/models.ts`) makes thumbnails from the preview inside Blender files (the `TEST` block, read through zstd or gzip compression and both file headers) and 3MF packages, laid on the tile colour with ffmpeg. Other thumbnails are drawn by a browser (`drawThumbnail`, or the viewer's own first view) and stored as sent, after checking they are a JPEG. Blender files are converted with `blender --background --factory-startup --disable-autoexec`, one at a time at low priority. Cached files are named by model id and file time and pruned after each scan.

Schema version 4 added models libraries, rebuilding `libraries` again in the same safe way as version 3.

## Locked folders

`src/lock.ts` keeps locked folders in the `locked_folders` table: the path, a comparison key (case-insensitive on Windows and macOS) and a scrypt hash of the folder's own PIN. Nothing on disk changes. Unlocks live only in memory, as random tokens in the HttpOnly, SameSite=Strict `rubicon_unlock` cookie (or the `X-Rubicon-Unlock` header for the CLI). Each token belongs to the device that unlocked: this computer, a paired device's session, or a trusted address. It ends after 15 idle minutes, on Lock now, when the browser forgets the cookie, or when the server restarts.

Hiding happens on the server. `server.ts` runs every API request inside `Locks.run`, which keeps the device's unlocked folders in an `AsyncLocalStorage`. The catalog registers two SQLite functions, `lock_active()` and `locked(path)`, and reads `items`, `series`, `albums`, `photos` and `models` through `visible()`, a subquery that leaves out rows in folders the request hasn't unlocked. SQLite flattens these subqueries, so indexes still apply, and `lock_active()` is asked once per statement, so nothing is checked row by row when no folder is locked. Every list, count, search, Home shelf and id lookup goes through them, so a locked id answers 404 like a missing one. Scans, thumbnails and other background work run outside any request and see everything, so a scan never mistakes a locked file for a deleted one; work a request starts stops counting as that request once it has been answered. `/api/fs`, scan status and the live event stream leave locked paths out the same way, and editing a library keeps the locked folders its editor can't see.

`npm run reset-locks` (`scripts/reset-locks.ts`, through `resetLocks`) removes every lock, or one folder's, straight from `library.db`, for anyone who can run the code in the repo. A running server checks SQLite's `data_version` at the start of each request and reads the locks again when another connection changed them.

An answer that touched an unlocked folder is sent with `Cache-Control: no-store`, so it doesn't stay in the browser's cache after the folder locks again. `test/lock.test.ts` sweeps every GET route while folders are locked, and fails when a new route that can show library contents isn't in the sweep.

## Live watch state

`Catalog` calls `onWatchChange` after every write to watch state, and `WatchEvents` (`src/events.ts`) sends it to each open `GET /api/events` as server-sent events. The shapes are in `src/contracts/events.ts`. Events hold item IDs and numbers only, never a title or path:

```
id: 1767225600
event: watch
data: {"items":[{"itemId":12,"position":63.5,"resume":63.5,"watched":0,"updatedAt":1767225600}]}
```

The stream is an ordinary route with the ordinary checks: this computer, or a paired device. Beyond that:

- It ends within 25 seconds of its device being unpaired.
- It doesn't count as the server being busy (`ctx.keepOpen`), so an open page doesn't delay an automatic update.
- A client that reconnects with `Last-Event-ID` or `?since=` is sent what changed in between.

In the browser, `web/live.js` listens while the page is on screen. Cards showing the item are redrawn in place. A view reloads its data only when an item is started, finished or unmarked. If the stream can't be opened, pages show what they loaded, as before.

## How the encoder is chosen

`src/encoders.ts` has an adapter for NVENC, Quick Sync, VAAPI, AMF, VideoToolbox and the processor. It is the only file that knows one from another. An adapter holds its ffmpeg options and declares what it can do: codecs, 10-bit video, HDR tone mapping, largest picture, burned-in subtitles, upscaling.

1. `decide` works out what a conversion needs, as `EncoderNeeds`.
2. `FFmpeg.pickEncoder` tries the encoder chosen in settings (`hwAccel`, `nvenc` by default), then the other graphics encoders, and takes the first that can do the job and runs on this computer. The processor is last and always works. Choosing `none` means only the processor.
3. If ffmpeg still fails before producing output, the session is retried on the processor.

Running on this computer is tested by encoding one blank frame with the real encoder options. The test starts when the server loads its library and is repeated only after settings change. Encoders after the first that works aren't tested, because nothing would use them.

Output is always H.264, or VP8 for browsers without H.264, which only the processor encodes. Decoding and filtering run on the processor for every encoder, so in practice the codec and the picture size are what differ: graphics encoders stop at 4096 pixels across, so an 8K conversion goes straight to the processor. HDR is never tone mapped, and no adapter claims to.

## What the web client assumes

These are what `web/` reads without a guard, so changing one breaks the page. The contracts above enforce the playback and pairing ones; nothing checks the rest.

- **Any error** is JSON with an `error` string that can be shown to the viewer. `401` anywhere but `/api/me` and `/api/pair/redeem` means "no longer paired" and returns to the pairing screen.
- **`POST /api/items/:id/play`** gives `mode` (`direct` or `transcode`), `transport`, `url`, `start`, `copyVideo`, `copyAudio`, `statusUrl` and `stopUrl`. In `transcode` mode `start` is where the stream really begins, and the player adds it to the video's own clock. `mimeType` is used for `hls-mse`.
- **`GET /api/play/:sid/status`** gives `error` and `errorStatus`. The player treats 503 and 507 as final, retries once on 404, and tries another format for anything else.
- **`GET /api/items/:id`** gives `media.audio` and `media.subtitles` as arrays, `previous` and `next` as a summary or null, and `duration`, which may be null.
- **Item summaries** always have `position` as a number and `watched` as a boolean. `position` is 0 once watched.
- **A library** has `items` for movies, `series` for shows, `allPhotos` and `albums` for photos, or `allModels` and `albums` for 3D models, never more than one kind, and always all of them in title order. The client sorts, filters and pages. Photos themselves are paged by the server.
- **Home** has an entry in `recent` for every library, even an empty one, so an empty `recent` means there are no libraries. A photos library's entry has `photos` instead of `items` or `series`, and a 3D models library's has `models`.
- **`GET /api/me`** has `local`, and `canPair` only when local.
- **`POST /api/pair`** gives at least one link with `svg` markup, and the page inserts it as it is. **`GET /api/pair/:code`** changes `pairedAt` on each pairing, which is how the dialog notices a second device.
- **URLs** in answers are relative to the page.

## The top five obstacles to a native or mobile client

1. **Most of the API has no written contract.** Playback and pairing have one now. Library and settings shapes are still whatever the handlers return and `web/` reads. There is no version anywhere, and a server that updates itself every minute can drop a field an installed app depends on. A browser tab reloads; an app doesn't.
2. **Pairing is built for browsers.** The device token is only ever sent as an HttpOnly cookie, writes need a CSRF header, and a device stays paired until it is removed in Settings → Devices. Bearer tokens are accepted, but nothing hands one out. Over plain HTTP the token can be read on the network, and iOS and Android block plain HTTP by default.
3. **Playback choices are a browser's choices.** The client lists codec names from `canPlayType`, with no level, bit depth, HDR or size. The server allows a short list of codecs through HLS, always as 8-bit H.264 when converting, with one quality and one audio track per session. A native player that can decode 10-bit HEVC gets it converted anyway, and changing audio or quality means a new session.
4. **Only watch state is pushed.** Scans and settings still have to be polled, and a phone's system closes the stream when an app goes to the background. The last write wins, so a client coming back online can overwrite newer progress with older.
5. **Behaviour lives in `web/`.** The order of fallbacks after a playback error (`recover` in `player.js`), resuming, autoplay and sorting are browser code, and `GET /api/libraries/:id` sends a whole library because the page does its own sorting and paging. Every new client would have to write these again.
