# Architecture

How Rubicon fits together. Function and module names are given instead of line numbers, which go stale.

The server owns all state and every side effect: the SQLite database, the scanner, ffmpeg, the HLS and libplacebo shader caches, photo thumbnails, 3D model thumbnails and Blender conversions, Whisper automatic captions, and local title translation. Clients are the browser app in `web/`, which the Electron window in `desktop/` also shows, the pairing window of the Windows tray app in `tray/`, and the synthetic-library CLI harness in `agent-harness/`.

## How a request is handled

`src/server.ts` creates the HTTP server. For each request it:

1. Serves `web/` for any path outside `/api/`. These files are public.
2. Refuses requests that a browser says came from another site (`Sec-Fetch-Site`), unless they carry a bearer token.
3. Works out who is asking. A request from this computer is **local** (when `trustLocal` is enabled). Otherwise the `rubicon_session` cookie or a bearer token has to belong to a paired **device** (or, with `RUBICON_TRUST_TAILNET=1`, a direct Tailscale peer). Either one gets the shared household profile. Routes that manage the server (folders, libraries, settings, updates, other devices) also call `requireManager` (`src/routes/access.ts`), which lets in the local computer and devices it has allowed; library folder paths are left out for everyone else. `test/access.test.ts` lists those routes.
4. Requires `X-Requested-With` on writes that don't use a bearer token.
5. Detects AI/CLI agent requests (`isAgentRequest` in `src/lock.ts`: `X-Rubicon-Agent` or `X-Requested-With: cli-anything-*`) and forces `denyUnlock: true` on the request's lock scope so agents never see unlocked folders.
6. Finds the route with `Router.match` (`src/http.ts`), calls the handler inside `Locks.run`, and sends what it returns as JSON. Errors are always `{ "error": "message", "code"?: "CODE" }`.

Three kinds of route are exceptions to step 3:

- `POST /api/pair/redeem` is public, because it is how a device becomes paired.
- `/api/control/*` takes only the tray app's control token.
- `GET` on a playback session's media files works without a cookie, because phone media players leave cookies out. The 192-bit session ID in the URL stands in for it, and stops working when its device is unpaired.

`src/http.ts` has no routes of its own. It holds `Router` (including `router.list()` for route introspection), JSON and file responses (byte ranges, async brotli/gzip compression), and the static asset handler for `web/`.

With `--headless`, `src/server.ts` loads everything except pairing on the first trusted request that needs the library. The pairing routes, `/api/me` and the device list are answered without it. Modules imported by that step may then be newer on disk than the ones already in memory, so a lazily loaded module shouldn't depend on new exports from `server.ts`, `http.ts`, `auth.ts`, `pairing.ts`, `network.ts`, `config.ts` or `db.ts`.

## Keeping the computer usable

Two rules keep Rubicon from slowing down or freezing the computer it runs on:

- **Pairing is quiet.** A request to a pairing route turns background work off for 90 seconds, and an open pairing screen keeps asking (the start page for at most 30 minutes). A newly paired device keeps it off for 5 minutes. Meanwhile `src/server.ts` (`pairingNow`) holds back automatic scans, 3D covers, captions, title translation, checks of the graphics card, updates, and Blender conversions for covers. What someone opens themselves still works. In the browser, `html.pairing-open` hides the page behind "Pair a device" and stops it drawing 3D covers.
- **Background programs share one limit.** `src/child-limits.ts` starts everything run with `lowPriority` or `heavy`: at most four at once, at the lowest priority. On Linux with a systemd user session they are also held to a quarter of the memory (2 to 6 GB) and half of the processor together, in `app-rubicon.slice`. Programs that can use gigabytes (`heavy`: Blender, Whisper, the hidden browser) start only with enough free memory and are ended first when it runs out. The Windows tray holds the server and everything it starts to half of the memory and 100 processes. Playback conversions are not part of the shared limit; `maxTranscodes` limits them.

`test/pairing-safe.test.ts` fails if opening a pairing screen starts any program.

## HTTP routes and contracts

`src/api.ts` is a thin facade that wires `registerRoutes` across domain modules under `src/routes/`:

| Module | Domain |
| --- | --- |
| `src/routes/helpers.ts` | Shared route wrapper (`route()`), parameter parsing, `requireLocal`, `intParam`, and cookie helpers |
| `src/routes/pairing.ts` | `/api/me`, `/api/pair*`, `/api/devices*`, `/api/control/pair*` |
| `src/routes/catalog.ts` | `/api/libraries*`, `/api/albums/:id`, `/api/photos/:id`, `/api/models/:id`, `/api/series/:id`, `/api/items/:id`, `/api/home`, `/api/search`, `/api/scan`, `/api/translate*`, `/api/surprise`, `/api/saved` |
| `src/routes/playback.ts` | `/api/items/:id/play`, `/api/play/:sid/*`, `/api/items/:id/{plan,direct,transcode,subtitles,frames,chapters,image}`, `/api/series/:id/image`, `/api/photos/:id/{thumb,full}`, `/api/models/:id/{thumb,files/*,view.glb,download}`, watch progress/state, and `/api/events` |
| `src/routes/lock.ts` | `/api/lock`, `/api/lock/unlock`, `/api/lock/lock`, `/api/lock/folders*`, `/api/lock/reset` |
| `src/routes/settings.ts` | `/api/settings`, `/api/upscale`, `/api/captions/setup`, `/api/updates*`, `/api/activity`, `/api/prefs*`, `/api/fs*` |

### Contracts (`src/contracts/`)

`src/contracts/` describes the JSON that routes take and return across all five domains (`pairing.ts`, `playback.ts`, `catalog.ts`, `lock.ts`, `settings.ts`) plus `events.ts`. It imports nothing outside `src/contracts/`, so TypeScript clients can reuse the same files directly. `src/contracts/schema.ts` is the zero-dependency validator; every schema carries a `desc` structural descriptor for machine-readable introspection (`npm run describe-api` / `scripts/describe-api.ts`).

Route handlers register contracted endpoints by key (`route('GET /api/devices', …)`). Incoming bodies are validated and stripped of unknown fields (400 on bad shape), and outgoing responses are checked against exact object shapes before sending (500 on drift, logging only the field path, never library values). `test/contracts.test.ts` pins these shapes independently.

### Pairing and devices

| Route | Who | Answer |
| --- | --- | --- |
| `GET /api/me` | anyone allowed in | whether the caller is local, whether it may manage the server, its device, and (local only) whether pairing is possible |
| `POST /api/pair` | local | the permanent pairing code, links and SVG QR codes; `{ reset: true }` replaces it |
| `GET /api/pair/:code` | local | `waiting`, `paired` or `expired` |
| `DELETE /api/pair/:code` | local | cancels the code |
| `POST /api/pair/redeem` | public | pairs the caller and sets its cookie |
| `GET /api/devices` | anyone allowed in | paired devices |
| `PUT /api/devices/:id` | local | takes `{ canManage }`: lets a device manage the server, or only watch |
| `DELETE /api/devices/:id` | managers, and the device itself | unpairs a device and stops its streams |
| `POST /api/devices/forget` | anyone allowed in | unpairs the caller |
| `POST /api/control/pair`, `GET` and `DELETE /api/control/pair/:code` | tray app | as above, with QR codes as rows of text |

### Playback and watch state

| Route | Answer |
| --- | --- |
| `POST /api/items/:id/play` | starts a playback session (supports per-session `upscale`, `upscalePreset`, `upscaleTarget` overrides) |
| `GET /api/play/:sid/status` | session state, active encoder, fallback flags, segment readiness, and errors |
| `GET /api/play/:sid/:file` | the media: `direct`, `stream`, `master.m3u8`, `index.m3u8`, `init.mp4`, `segNNNNN.m4s` |
| `DELETE /api/play/:sid` | ends the session |
| `GET /api/items/:id/plan`, `GET /api/items/:id/transcode`, `GET /api/items/:id/direct`, `GET` and `DELETE /api/hls/:sid…` | cookie-only playback and planning endpoints |
| `GET /api/items/:id/subtitles/:key`, `GET /api/items/:id/chapters`, `GET /api/items/:id/frames/:slot` | text subtitles (WebVTT, including `auto` Whisper captions), chapter markers, and timeline preview frames |
| `POST /api/items/:id/progress` | saves position; 90% or more counts as watched |
| `POST /api/items/:id/watched`, `POST /api/series/:id/watched` | marks watched or unwatched (optionally per season) |
| `GET /api/events` | server-sent events stream of watch-state changes, and of build jobs for pages on the server's own computer |

### Library, photos and 3D models

| Route | Answer |
| --- | --- |
| `GET /api/libraries`, `GET /api/libraries/:id` | all libraries; everything in one library (`items`, `series`, `allPhotos`+`albums`, or `allModels`+`albums`) |
| `POST /api/libraries`, `PUT` and `DELETE /api/libraries/:id` | adds, updates or removes a library |
| `PUT /api/libraries/:id/hidden` | takes `{ hidden }`: leaves a library out of the side bar, Home, Search, Surprise me and Watchlist on every device (`hidden: true` in `GET /api/libraries`); not a lock |
| `GET /api/series/:id`, `GET /api/items/:id` | a show with episodes; a movie or episode with tracks, chapters, auto-caption status, and neighbours |
| `GET /api/home`, `GET /api/search`, `GET /api/surprise`, `GET /api/saved` | Home shelves, title search, random pick, and watchlist lookup |
| `GET /api/items/:id/image`, `GET /api/series/:id/image` | posters, stills, or animated GIF previews |
| `POST /api/libraries/:id/scan`, `POST` and `GET /api/scan` | starts a scan (with optional `{ confirmEmpty }`); progress and per-root status |
| `GET /api/translate`, `POST /api/translate`, `GET /api/translate/models` | local title translation status, trigger, and available local GGUF / `llama-server` models |
| `GET /api/libraries/:id/photos`, `GET /api/albums/:id`, `GET /api/photos/:id`, `GET /api/photos/:id/{thumb,full}` | paginated photo browsing (up to 500/page, default 200), thumbnails (`s`/`m`), and full images |
| `GET /api/libraries/:id/models`, `GET /api/models/:id`, `GET /api/models/:id/{files/*,view.glb,thumb,download}` | paginated 3D model browsing (`sort=name\|changed\|size` and `order=asc\|desc`, also on `GET /api/albums/:id` for a folder of models and on `GET /api/models/:id` for its neighbours), sidecar assets, Blender glTF conversion, static/animated thumbnails, and downloads |

Only a local caller is sent an item's, photo's, or model's full server path.

### Locked folders

| Route | Answer |
| --- | --- |
| `GET /api/lock` | folders this device has unlocked (paths local-only), expiry, backoff timer, and `canReset` |
| `POST /api/lock/unlock` | `{ pin }`: opens folders matching that PIN for this device and sets `rubicon_unlock`; `403 WRONG_PIN`, `429 PIN_PAUSED`, or `403 AGENT_FORBIDDEN` for agent/CLI clients |
| `POST /api/lock/lock` | `{ id?, library? }`: re-locks one folder, a library, or everything unlocked |
| `POST /api/lock/folders` | `{ pin, item \| series \| album \| library \| path }`: locks a folder or whole-computer library |
| `PUT` and `DELETE /api/lock/folders/:id` | changes the PIN of, or removes, a folder this device has unlocked; 404 otherwise |
| `POST /api/lock/reset` | `{ path }`: local non-agent callers only (`403 AGENT_FORBIDDEN` for agents); removes a lock without its PIN |

### Settings, activity and storage

| Route | Answer |
| --- | --- |
| `GET` and `PUT /api/settings` | config, encoder/upscale capabilities, and runtime details; program paths and local model settings are local-only |
| `GET /api/upscale` | `enabled`, `available`, `reason`, `shaders`, `preset`, and `target` |
| `GET` and `POST /api/captions/setup` | automatic Whisper captions installation status and one-click setup |
| `GET` and `POST /api/activity` | active streams, scan/caption/translation progress, and local pause/resume/retry controls |
| `GET /api/updates`, `PUT /api/updates`, `POST /api/updates/check` | GitHub auto-updater status, preference, and manual check |
| `GET /api/prefs`, `PUT /api/prefs/:key` | household view preferences |
| `GET /api/fs`, `GET /api/fs/locations`, `GET /api/fs/search`, `GET/POST/DELETE /api/fs/mounts*` | server folder browser, recursive filename search, and saved mount locations |

## Playback and GPU upscaling

`MediaService` in `src/media.ts` coordinates the playback and media modules in `src/media/`:

| File in `src/media/` | Job |
| --- | --- |
| `probe.ts` | Play-time checks: readable source file, Vulkan/libplacebo upscaling probe, and bundled GLSL shader verification |
| `decision.ts` | Pure `decide()` function turning item metadata, client capabilities, and upscale options (`preset`, `target`) into one playback plan |
| `sessions.ts` | `PlaySessions`: active sessions, HLS segment pacing/eviction, cache budget enforcement, and idle cleanup |
| `playlist.ts` | Rewrites ffmpeg's HLS playlist for Apple players and sliding-window eviction |
| `transcoder.ts` | `Transcoder`: concurrency limit (`maxTranscodes`), encoder selection, fallback retries (without upscale, then CPU), and progressive MP4/WebM streaming |
| `artwork.ts` | Embedded/sidecar text subtitles, preview frames, thumbnails, posters, animated previews, and `JobPool` |
| `captions.ts` | Background `whisper.cpp` English movie caption generation (skips locked folders and locked libraries) |
| `caption-setup.ts` | One-click download and installation of `whisper-cli` and the multilingual base GGML model |
| `photos.ts` | `PhotoArt`: on-demand EXIF-oriented thumbnails (`s`/`m`) and full conversions with ffmpeg or ImageMagick fallback |
| `glb-light.ts` | Copies of large GLB files with textures shrunk to 2048 px, for the viewer and thumbnails (`view.glb?light=1`) |
| `models.ts` | `ModelArt`: exported-GLB lookup for Blender files, 3D model sidecar asset serving (blocking locked subfolders), Blender-to-glTF conversion, and static/turntable thumbnails |

### Server-side GPU upscaling & HDR tone mapping

When `upscale` is enabled (globally or per playback session) and the server has a Vulkan GPU with `libplacebo`-enabled ffmpeg:

- Videos below the configured `upscaleTarget` (`1080`, `1440`, or `2160`) are scaled on the GPU with `libplacebo`, normalizing colors to BT.709 and applying GPU `bt.2390` HDR tone mapping for HDR sources.
- Bundled GLSL shaders in `shaders/` (`cas.glsl`, `sharp-sr.glsl`, `anime-restore.glsl`) are selected according to `upscalePreset` (`balanced`, `sharp`, `cinematic`, `anime`), with compiled shader pipelines cached under `cache/placebo` in the data directory.
- If GPU upscaling fails before producing frames, the transcoder retries without upscaling, and then on the CPU encoder.

### Client-side Direct Play enhancement

For Direct Play streams (where the server does not re-encode), `web/enhance.js` offers an optional browser-side WebGL2 shader pipeline (`off`, `cas`, `fsr`, `anime`) running directly on the viewer's GPU.

## Local title translation (`src/translate.ts`)

Titles written in non-Latin scripts are translated once locally and cached in `translations` in `library.db`:

- Uses Hermes Agent's local model runtime: `llama.cpp` (`llama-server`) over its OpenAI-compatible `/v1` endpoint at default `http://127.0.0.1:18434/v1` with default model `gemma-4-E4B-it-Q4_K_M`.
- Automatically discovers a running Hermes managed `llama-server` via `~/.hermes/runtimes/llamacpp/server.json` (including its loopback URL and bearer token) and local GGUF files in `~/.hermes/models/*.gguf`.
- Enforces loopback-only addresses (`isLocalModelUrl`) so titles never leave the server computer, and skips titles belonging to locked folders or locked libraries.

## Database table ownership (`src/db.ts`)

| Tables | Owner module | Purpose |
| --- | --- | --- |
| `users`, `sessions`, `pairing_codes` | `src/auth.ts`, `src/pairing.ts` | Household profile, paired devices (a hash of each one's token, and whether it may manage), and permanent pairing code |
| `libraries`, `series`, `items`, `progress`, `translations` | `src/catalog.ts`, `src/scanner.ts`, `src/translate.ts` | Video libraries, shows, movies/episodes, watch state, and cached English titles |
| `albums`, `photos`, `models` | `src/catalog.ts`, `src/scanner.ts` | Photo and 3D model folder albums and gallery entries |
| `locked_folders` | `src/lock.ts` | Locked folder/library keys and scrypt PIN hashes |
| `mounts`, `prefs`, `root_scans`, `hidden_libraries` | `src/catalog.ts`, `src/scanner.ts` | Saved storage locations, household view preferences, root scan health, and libraries hidden to tidy up |

## Locked folders (`src/lock.ts`)

`locked_folders` stores path keys (or `library:<id>` for whole-computer libraries) and scrypt PIN hashes. Nothing on disk changes. Unlocks live in memory as random tokens in the HttpOnly, SameSite=Strict `rubicon_unlock` cookie, scoped to the unlocking device, and expire after 15 idle minutes, on Lock now, on browser close, or on server restart. Requests a page makes by itself don't count as use: `AUTOMATIC_READ` in `src/server.ts` lists the reads that only ever repeat by themselves, and `api(path, { background: true })` marks any other one. A new timer or stream in `web/` needs one of the two.

Hiding happens on the server via `Locks.run` (`AsyncLocalStorage`) and SQLite functions `lock_active()` / `locked(path)` / `locked_library(id)` inside `Catalog`'s `visible()` subqueries. Locked IDs answer `404` like missing ones. Agent/CLI requests (`isAgentRequest`) are denied unlock/reset (`403 AGENT_FORBIDDEN`) and always run with `denyUnlock: true`, ignoring unlock cookies or headers. Background title translation and Whisper captions skip locked folders and libraries via `locks.isLocked(...)`, and 3D model sidecar serving (`src/media/models.ts`) checks `locks.hidden(...)` on every resolved asset path.

Answers that touched an unlocked folder are sent with `Cache-Control: no-store`. `test/lock.test.ts` sweeps every GET route while folders are locked and fails if a new route exposing library contents is omitted.

## Web client (`web/`)

`web/` uses plain browser ES modules with no framework or bundler. Shared navigation and card rendering live in `web/nav.js` and `web/cards.js` so views (`app.js`, `browse.js`, `player.js`, `photos.js`, `models.js`, `settings.js`, `lock.js`, `hide.js`, `pair.js`) form a strict DAG with zero circular imports (verified by `npm run check`). `web/live.js` subscribes to `GET /api/events` for live watch-state updates, and `web/enhance.js` provides optional WebGL2 Direct Play enhancement. Lists of folders and albums are built with `longList` in `web/lib.js`: 80 cards at first, and more as the end nears the screen.

## Notes for future native or mobile clients

1. **Contracted JSON API with introspection:** All five JSON API domains now have runtime-validated contracts in `src/contracts/` and a machine-readable manifest via `npm run describe-api`. Binary media endpoints and a few auxiliary endpoints (`/api/activity`, `/api/prefs`, `/api/translate`) remain uncontracted.
2. **Pairing is built for browsers:** Device tokens are issued as HttpOnly cookies (bearer tokens are accepted if provided, though no endpoint currently mints a bearer token). Deploy behind HTTPS or Tailscale so cookies do not travel over plain HTTP.
3. **Single-rendition HLS sessions:** Each converted session targets one quality and one audio track; switching quality or audio starts a new session.
4. **Live events cover watch state and build jobs only:** Scans, captions, and translation progress are polled via `/api/scan`, `/api/activity`, and `/api/translate`.
5. **View sorting/filtering defaults live in `web/`:** Movie/show library pages return full sorted lists for client-side filtering; photo and 3D model libraries are server-paginated.
