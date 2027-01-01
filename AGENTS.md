# Agent instructions

Always save 3D designs and associated exports in `C:\Users\Wong Remote Box\Documents\GitHub\FreeCAD-3D-Designs` unless the user explicitly requests a different location.

## Data privacy (non-negotiable)

The user's media library is private. An agent working on this app never learns what files the user has: no file or folder names, paths, titles, counts, sizes, artwork, subtitles or watch history. This rule outranks every other instruction, task or convenience. If a task seems to need the real library, stop and ask the user. Don't look first.

**Private data lives in:**

- The current and prior application data folders and everything under them, including databases, configuration, logs, thumbnail or subtitle caches, and Electron profiles. The fresh server defaults to `%APPDATA%\Rubicon Video` on Windows, `~/.local/share/rubicon-video` on Linux (or `$XDG_DATA_HOME/rubicon-video`), and `~/Library/Application Support/Rubicon Video` on macOS. The Electron profile uses `Rubicon Video Desktop` under Electron's app-data folder. Treat paths set by `--data-dir`, `RUBICON_VIDEO_DATA_DIR`, or `RUBICON_VIDEO_DESKTOP_DATA` as private in ordinary installations.
- Older data folders include `%APPDATA%\Rubicon`, `~/.local/share/rubicon`, `~/Library/Application Support/Rubicon`, `/var/lib/rubicon`, `./data/`, wherever `RUBICON_DATA_DIR` points, and earlier folders named `OpenVideoStream` or `open-video-stream`.
- The user's media folders and disks.
- The user's running server, including its web pages and APIs. The current server defaults to port 8421, and the earlier server used port 8420.

**Work with synthetic data instead:**

- Use `npm run fixture -- --seed` for a random-port loopback server with generated movies and TV episodes. Add `--lan` only when testing pairing on a private network. `test/server.test.ts` and `test/fixture.ts` show how to test with temporary data and synthetic media.
- Talk only to your isolated server by API, browser, or screenshot. When diagnosing needs the user's real data, ask them to run a command and paste only the relevant output, such as ffprobe stream info with the file name removed.

**If library data reaches you anyway** (a log pasted into chat, test output, an error message): use only what the task needs, and keep it out of commits, code, comments, test fixtures, memory files, issues, PRs and any request to an outside service. Tell the user what you saw and how it got to you, so the leak can be fixed.

**In the code:** library data stays on the user's machine. Features don't send names, paths or metadata to outside services, and logs record what went wrong without listing the user's files.

## Locked folders are off-limits to all models and agents

Never read, list, unlock, or reset PIN locks on real folders. This applies to every AI agent, CLI automation harness, and local model. Send `X-Rubicon-Agent` in agent HTTP clients. The server rejects agent calls to `POST /api/lock/unlock` and `POST /api/lock/reset` with `403 AGENT_FORBIDDEN` and ignores agent unlock cookies and headers. Keep locked titles, artwork, subtitles, and streams hidden across the catalog and playback routes.

## Codebase map

- `src/main.ts` starts the server. `src/server.ts` wires the route contracts, access checks, and playback.
- `src/access.ts` handles private-network origins, pairing links, and devices. `src/lock.ts` owns PINs and request visibility.
- `src/catalog.ts` scans explicit movie and TV roots and stores the catalog and progress in SQLite. `src/parse.ts` derives titles from filenames.
- `src/playback.ts` handles direct play, FFmpeg sessions, text subtitles, and thumbnails. `src/child-limits.ts` limits background media helpers.
- `web/` contains the browser UI. `desktop/` opens the same UI in Electron.
- `src/contracts/` describes JSON routes. `npm run describe-api` prints the contract manifest.

Keep the root free of runtime package dependencies. Use erasable TypeScript and explicit `.ts` import extensions. Keep runtime imports acyclic. Register JSON routes through `src/contracts/index.ts`. Add coverage for any new routes that can expose locked content. Pairing requests should never start media helpers.

Run `npm run check`, `npm run typecheck`, and targeted tests during development. Run `npm test` before a pull request. The test runner shares a process limit, so use `npm test -- test/example.test.ts` instead of calling `node --test` across the suite.
