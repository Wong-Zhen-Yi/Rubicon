# Architecture

How Rubicon fits together. It began as an audit, made before the server had typed contracts, encoder adapters and live sync. Function names are given instead of line numbers, which go stale.

The server owns all state and every side effect: the SQLite database, the scan, ffmpeg and the HLS cache. Clients are the browser app in `web/`, which the Electron window in `desktop/` also shows, and the pairing window of the Windows tray app in `tray/`. Nothing else talks to the API, apart from the test harness in `agent-harness/`.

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

### Settings

| Route | Answer |
| --- | --- |
| `GET` and `PUT /api/settings` | config and system details. Settings that name a program can only be changed locally |
| `GET /api/upscale` | whether upscaling is on and possible |
| `GET /api/prefs`, `PUT /api/prefs/:key` | view choices shared by every device |
| `GET /api/fs` | the folder picker |

## Playback: what `src/media.ts` does

One class, `MediaService`, about 1,400 lines, holds three jobs that only meet in a few places, plus artwork and subtitles.

**Probing.** Files are probed when scanned, not when played: `src/scanner.ts` runs ffprobe, the streams are stored in `items.probe_json`, and `mediaInfo` in `src/catalog.ts` reads them back. What `media.ts` still checks at play time is whether the file can be read (`ensureReadableFile`), where the nearest keyframe is (`FFmpeg.keyframeAtOrBefore`), and whether the GPU can upscale (`refreshUpscale`, `readyUpscaleStatus`).

**Deciding.** `decide` turns an item and what the client says it can play into one plan: direct play, or which of video and audio to copy and which to convert, at what size and bitrate. It does no I/O. Its only state is the upscale setting and the result of the upscale check. `createPlaySession` (current) and `plan` (older) both call it, and build nearly the same session object three times over.

**HLS sessions.** The largest part. `sessions` maps an ID to a `PlaySession`. A session's ffmpeg starts when its playlist is first asked for (`ensureHlsReady`, `startHlsProcess`). After that the code:

- pauses ffmpeg when it gets 45 segments ahead of the player, and resumes it at 20 (`updateThrottle`, not on Windows, which has no SIGSTOP)
- deletes segments already watched (`pruneWatchedSegments`)
- keeps the whole cache within `maxHlsCacheBytes`, ending the largest session if it must (`enforceHlsBudget`)
- rewrites ffmpeg's playlist for Apple players and pruned streams (`formatHlsPlaylist`)
- stops sessions nobody has used for 45 minutes, or 4 hours for direct play

**What ties them together.** Progressive streaming (`streamProgressive`) and HLS share the `maxTranscodes` slot count and the same two retries: without upscaling, then without the graphics encoder. That shared pool of slots, and `sessions`, are the state a split has to pass around.

## Live watch state

`Catalog` calls `onWatchChange` after every write to watch state, and `WatchEvents` (`src/events.ts`) sends it to each open `GET /api/events` as server-sent events. The shapes are in `src/contracts/events.ts`. Events hold item IDs and numbers only, never a title or path:

```
id: 1767225600
event: watch
data: {"items":[{"itemId":12,"position":63.5,"resume":63.5,"watched":0,"updatedAt":1767225600}]}
```

The stream is an ordinary route with the ordinary checks: this computer, or a paired device. Beyond that:

- It ends when its device is unpaired, or within 25 seconds of the device expiring. Holding it open doesn't count as using the device, so an idle page is still forgotten after 12 hours.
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
- **A library** has `items` for movies or `series` for shows, never both, and always all of them in title order. The client sorts, filters and pages.
- **Home** has an entry in `recent` for every library, even an empty one, so an empty `recent` means there are no libraries.
- **`GET /api/me`** has `local`, and `canPair` only when local.
- **`POST /api/pair`** gives at least one link with `svg` markup, and the page inserts it as it is. **`GET /api/pair/:code`** changes `pairedAt` on each pairing, which is how the dialog notices a second device.
- **URLs** in answers are relative to the page.

## The top five obstacles to a native or mobile client

1. **Most of the API has no written contract.** Playback and pairing have one now. Library and settings shapes are still whatever the handlers return and `web/` reads. There is no version anywhere, and a server that updates itself every minute can drop a field an installed app depends on. A browser tab reloads; an app doesn't.
2. **Pairing is built for browsers.** The device token is only ever sent as an HttpOnly cookie, writes need a CSRF header, and a device unused for 12 hours is forgotten. Bearer tokens are accepted, but nothing hands one out. Over plain HTTP the token can be read on the network, and iOS and Android block plain HTTP by default.
3. **Playback choices are a browser's choices.** The client lists codec names from `canPlayType`, with no level, bit depth, HDR or size. The server allows a short list of codecs through HLS, always as 8-bit H.264 when converting, with one quality and one audio track per session. A native player that can decode 10-bit HEVC gets it converted anyway, and changing audio or quality means a new session.
4. **Only watch state is pushed.** Scans and settings still have to be polled, and a phone's system closes the stream when an app goes to the background. The last write wins, so a client coming back online can overwrite newer progress with older.
5. **Behaviour lives in `web/`.** The order of fallbacks after a playback error (`recover` in `player.js`), resuming, autoplay and sorting are browser code, and `GET /api/libraries/:id` sends a whole library because the page does its own sorting and paging. Every new client would have to write these again.
