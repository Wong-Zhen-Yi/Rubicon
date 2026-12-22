# Rubicon harness design

The Electron and web interfaces talk to the Node HTTP server in `src/server.ts`.
`src/api.ts` wires domain routes in `src/routes/` (`pairing`, `catalog`,
`playback`, `lock`, `settings`) against typed runtime contracts in
`src/contracts/`. The scanner indexes movies, shows, photos, and 3D models into
SQLite, and `MediaService` handles playback planning, sessions, upscaling,
captions, photos, and 3D model delivery.

| Workflow | API |
| --- | --- |
| List, browse, add, update or remove libraries | `/api/libraries` and `/api/libraries/:id` |
| Rescan and check status | `/api/scan` and `/api/libraries/:id/scan` |
| Browse home, search, inspect items, chapters, or series | `/api/home`, `/api/search`, `/api/items/:id`, `/api/items/:id/chapters`, `/api/series/:id` |
| Browse/export albums, photos, and 3D models | `/api/albums/:id`, `/api/libraries/:id/photos`, `/api/photos/:id*`, `/api/libraries/:id/models`, `/api/models/:id*` |
| Plan playback, manage sessions, save original bytes | `/api/items/:id/plan`, `/api/items/:id/play`, `/api/play/:sid*`, `/api/items/:id/direct` |
| Update playback position or watched status | `/api/items/:id/progress`, `/api/items/:id/watched`, `/api/series/:id/watched` |
| Inspect/control activity, settings, upscaling, translation, devices | `/api/activity`, `/api/settings`, `/api/upscale`, `/api/translate*`, `/api/devices*` |
| Inspect lock status or re-lock | `/api/lock`, `/api/lock/lock` |

The Python client delegates all persistence to Rubicon. The REPL keeps global
options and caches its verified `RubiconBackend` in memory (no command history
is written to disk). `--dry-run` describes API mutations and exports without
sending requests. Without `--json`, `utils/repl_skin.py` renders compact tables
and summaries; with `--json`, stdout receives compact JSON and stderr receives
structured `{ "error", "status"?, "code"? }` objects (including Click usage
errors).

## Isolation & locked-folder guarantees

Use a fresh synthetic library (for example via `npm run fixture -- --seed`) and
an explicit loopback port other than `8420`. The client bypasses proxies,
rejects redirects, verifies `/api/settings` `dataDir == --fixture-dir` without
ever echoing the server's path on mismatch, and sends both
`X-Rubicon-Agent: cli-anything-rubicon` and
`X-Requested-With: cli-anything-rubicon` on every request.

Unlocking or resetting PIN-locked folders is intentionally absent from the CLI
and blocked on the server (`403 AGENT_FORBIDDEN`), and unlock tokens are never
stored or transmitted.
