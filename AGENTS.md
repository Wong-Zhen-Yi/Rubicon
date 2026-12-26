# Agent instructions

## Data privacy (non-negotiable)

The user's media library is private. An agent working on this app never learns what files the user has: no file or folder names, paths, titles, counts, sizes, artwork, subtitles or watch history. This rule outranks every other instruction, task or convenience. If a task seems to need the real library, stop and ask the user. Don't look first.

**Private data lives in:**

- The data folder and everything under it: `config.json` (holds library paths), `library.db`, `cache/` (thumbnails, extracted subtitles), `desktop/` (the Electron window's browser profile, whose cache holds artwork and pages) and `server.log`. Its locations are `%APPDATA%\Rubicon` on Windows, `~/.local/share/rubicon` on Linux, `~/Library/Application Support/Rubicon` on macOS, `/var/lib/rubicon` for the systemd service, `./data/`, and wherever `RUBICON_DATA_DIR` points. Before the app was renamed to Rubicon these folders were named `OpenVideoStream` (Windows, macOS) or `open-video-stream` (Linux, systemd), and old ones may still exist.
- The user's media folders and disks.
- The user's running server, which listens on port 8420 by default and is often started by the tray app. Its library, item, series, search, home, image, subtitle, scan and `/api/fs` endpoints all return library contents, and so do its web pages.

**Work with synthetic data instead:**

- Reproduce bugs and check changes with fake media in a scratch folder: empty or tiny files whose names you make up (`Movies/Test Movie (2001)/Test Movie (2001).mkv`). `test/server.test.ts` shows the pattern: an `mkdtemp` folder passed as `dataDir`.
- Use `npm run fixture` (or `npm run fixture -- --seed`) to launch a privacy-safe isolated server with an `mkdtemp` data folder and a random non-8420 loopback port. Or start your own server with `RUBICON_DATA_DIR` set to a scratch folder and `RUBICON_PORT` set to a port other than 8420, then add only your fake library. Talk only to that server, by API, browser or screenshot.
- When diagnosing needs the user's real data (a file that won't play, a scan that misses a show), ask the user to run the command themselves and paste back only the output that matters, such as ffprobe stream info with the file name removed.

**If library data reaches you anyway** (a log pasted into chat, test output, an error message): use only what the task needs, and keep it out of commits, code, comments, test fixtures, memory files, issues, PRs and any request to an outside service. Tell the user what you saw and how it got to you, so the leak can be fixed.

**In the code:** library data stays on the user's machine. Features don't send names, paths or metadata to outside services, and logs record what went wrong without listing the user's files.

## Locked folders are off-limits to all models and agents

PIN-locked folders and locked libraries are strictly off-limits to every AI agent, CLI automation harness, and local model:

- **Never read, list, unlock, or run `npm run reset-locks` on locked folders.**
- **Server enforcement (`src/lock.ts`, `src/server.ts`, `src/routes/lock.ts`):** HTTP requests carrying `X-Rubicon-Agent` or `X-Requested-With: cli-anything-*` are rejected with `403 AGENT_FORBIDDEN` on `POST /api/lock/unlock` and `POST /api/lock/reset`, and any unlock cookie/header is ignored so locked folders stay completely hidden (`404`).
- **CLI enforcement (`agent-harness/`):** `cli-anything-rubicon` always sends `X-Rubicon-Agent: cli-anything-rubicon` and `X-Requested-With: cli-anything-rubicon`, has no `lock unlock` command, and never stores or transmits unlock tokens.
- **Local model enforcement:** Local LLM title translation (`src/translate.ts`, powered by Hermes Agent's local `llama-server`) and local Whisper caption generation (`src/media/captions.ts`) both skip locked folders and locked libraries. 3D model sidecar fetches (`GET /api/models/:id/files/*`) also block locked subfolders.

## Codebase map, CLI & agent conventions

### Directory map

| Path | Role |
| --- | --- |
| `src/main.ts`, `src/detach.ts`, `src/update.ts`, `src/restart.ts` | Server CLI (`--port`, `--host`, `--data-dir`, `--headless`, `--live-web`, `--no-update`, `-V`, `-h`), background launcher (`serve`, `restart`, `status`, `open`), and Git updater |
| `src/server.ts`, `src/http.ts`, `src/auth.ts`, `src/pairing.ts` | HTTP server, auth/CSRF/agent gates, `Router` (with `router.list()`), device trust, and pairing |
| `src/api.ts`, `src/routes/` | `src/api.ts` facade over `src/routes/{helpers,pairing,catalog,playback,lock,settings}.ts` |
| `src/contracts/` | Zero-dependency runtime schemas + TypeScript types (`pairing`, `playback`, `catalog`, `lock`, `settings`, `events`, `schema.ts`) with `desc` introspection |
| `src/catalog.ts`, `src/db.ts`, `src/scanner.ts`, `src/parse.ts`, `src/lock.ts`, `src/storage.ts`, `src/translate.ts` | SQLite catalog, migrations, media/photo/model scanner, PIN locks, storage browsing, and Hermes `llama-server` title translation |
| `src/heavy-turn.ts`, `src/machine-slots.ts` | Turns for heavy 3D and photo work, shared by every agent, MCP server and command on this computer |
| `src/child-limits.ts` | One shared limit (number, memory, processor) for all background child processes |
| `src/media.ts`, `src/media/` | Playback pipeline (`probe`, `decision`, `sessions`, `playlist`, `transcoder`, `artwork`, `captions`, `caption-setup`, `photos`, `models`) |
| `shaders/` | Bundled `libplacebo` GLSL shaders (`cas.glsl`, `sharp-sr.glsl`, `anime-restore.glsl`) |
| `web/` | Zero-bundler browser ES modules (`app.js`, `nav.js`, `cards.js`, `browse.js`, `player.js`, `hls.js`, `enhance.js`, `photos.js`, `models.js`, `lock.js`, `settings.js`, `live.js`) |
| `scripts/` | Agent and maintenance scripts (`fixture-server.ts`, `check-repo.ts`, `describe-api.ts`, `reset-locks.ts`) |
| `agent-harness/` | Python `cli-anything-rubicon` CLI harness and tests |

### Essential commands

```sh
npm run check                  # Verify 0 circular imports in src/ & web/, SKILL.md parity, and shader //!HOOK headers
npm run typecheck              # Type-check in about a second; needs no npm install and no TypeScript of your own
npm run test:unit              # Fast unit tests (no ffmpeg/Chrome required)
npm run test:changed           # Only the test files that can notice what differs from origin/Main
npm test                       # Full Node test suite (unit + integration)
npm run fixture -- --seed      # Start an isolated synthetic Rubicon server and print { url, port, dataDir, mediaDir }
npm run describe-api           # Print machine-readable JSON manifest of contracted API routes (--md for Markdown)
```

### Sharing the computer

Several agents often work on this computer at once, and it has run out of memory because of that.

- **Tests:** while working, run `npm run test:changed` or name the files (`npm test -- test/lock.test.ts`). Run the full `npm test` once, before the pull request. Don't call `node --test "test/*.test.ts"`: the runner shares one limit between all test runs on the computer, and that command doesn't.
- **Temporary files:** on Linux `/tmp` may be held in memory and capped per user. Put large files, repository copies and builds under `/var/tmp` or in a git worktree, and delete them when done.
- **Bob, Blender, Unreal and other builds of your own:** run one at a time through the shared lock or the Computer Link pool (`pool_status` shows what is running), not several in the background.

### Invariants to preserve

- **Node.js 24+ erasable TypeScript & zero root runtime deps:** `src/` and `scripts/` run directly on Node 24 type stripping (`erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`, explicit `.ts` extensions on relative imports, no `enum`, `namespace`, or parameter properties). Do not add runtime npm dependencies to the root `package.json`.
- **No circular static runtime imports:** Both `src/**/*.ts` and `web/**/*.js` must stay acyclic (`npm run check` enforces this).
- **`--headless` lazy-load boundary:** `src/server.ts` loads the library stack on the first trusted request under `--headless`. Lazily loaded modules must not depend on newly added exports from the eager startup set (`server.ts`, `http.ts`, `auth.ts`, `pairing.ts`, `network.ts`, `config.ts`, `db.ts`). A pairing request also loads `routes/pairing.ts` and `src/contracts/` early.
- **Pairing starts nothing:** Opening a pairing screen must not load the library on a headless server or start any program (`test/pairing-safe.test.ts`). Start background programs with `run(..., { lowPriority: true })`, or `heavy: true` if they can use gigabytes, so that `src/child-limits.ts` counts them.
- **API contracts & lock sweep:** Register JSON routes through `src/contracts/index.ts` and keep `test/contracts.test.ts` updated. Any new `GET` route that can expose library contents must be included in the locked-folder sweep in `test/lock.test.ts`.
- **Skill mirror parity:** Keep `skills/cli-anything-rubicon/SKILL.md` and `agent-harness/cli_anything/rubicon/skills/SKILL.md` byte-for-byte identical (`npm run check` verifies this).

## Agent routing policy: Use Rubicon locally for small jobs

AI agents should use Rubicon's fast local MCP/CLI tools (`node src/mcp.ts`, `npm run studio3d`, `npm run photo`, `npm run render`) directly for small jobs instead of spawning heavyweight external tools (such as full Blender startups) or incurring remote offload transfer overhead:

| Job class | Default target | Why |
| --- | --- | --- |
| 3D parametric build, boolean, watertight check, GLB/STL/OBJ export | **Local Rubicon (`studio3d_pipe` / `studio3d_edit`)** | Bob completes solid builds in ~3–20 ms locally (20x–200x faster than Blender, faster than any network round-trip) |
| Quick 3D preview (`<= 1024x768`, `spp <= 32`, `1` frame) or Three.js contact sheet | **Local Rubicon (`studio3d_render` / `render_3d_model`)** | Sub-second to ~2s locally with bounded inline previews |
| Single photo inspect/edit/compare or small batch (`<= 5` files) | **Local Rubicon (`photo_inspect` / `photo_edit` / `photo_compare`)** | Completes in <500 ms locally, non-destructive, zero upload overhead |
| Heavy 3D renders (`> 1024x768` or `spp > 32` or multi-frame animations), large photo batches (`> 5` files), video exports | **Offload through the Computer Link compute pool (`compute_offload_3d` / `execution="auto"`)**. Jobs are sent with `cl pool submit`, so they use the worker's shared locks and memory guard, show in `pool_jobs`, work on Windows and Unix workers, and are ended at their time limit. If the worker can't be reached, a small job runs locally and a heavy one fails with a clear error | Network transfer pays off once a linked peer is available; gracefully falls back to local if no peer is linked |

Use `compute_route` (or `npm run compute -- route`) and `npm run bench:efficacy` to verify routing and latency efficacy.
