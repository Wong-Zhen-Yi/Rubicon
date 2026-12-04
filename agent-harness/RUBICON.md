# Rubicon harness design

Open Video Stream is now Rubicon. The Electron and web interfaces use the Node
HTTP server in `src/server.ts`. The API in `src/api.ts` owns library management,
search, playback planning and watch state. The scanner uses FFprobe to index
media into SQLite. Rubicon serves original media through its direct playback
endpoint.

| Workflow | API |
| --- | --- |
| List, browse, add, update or remove libraries | `/api/libraries` and `/api/libraries/:id` |
| Rescan and check status | `/api/scan` and `/api/libraries/:id/scan` |
| Browse the home view, search, inspect items or series | `/api/home`, `/api/search`, `/api/items/:id`, `/api/series/:id` |
| Inspect playback decisions and save original bytes | `/api/items/:id/plan` and `/api/items/:id/direct` |
| Update playback position or watched status | `/api/items/:id/progress`, `/api/items/:id/watched`, `/api/series/:id/watched` |

The Python client delegates persistence to Rubicon. The REPL keeps connection
options in memory and uses the same commands as one-shot invocations. Dry runs
show the proposed API mutation or export without making a request. There is no
client-side project, persisted history, or undo stack. Scans run asynchronously.

Use a fresh synthetic library and an explicit loopback port. The client
bypasses proxies, rejects redirects, and excludes the default server port.
Before its first request it reads `/api/settings` and refuses the server unless
its `dataDir` is the directory passed as `--fixture-dir`.
Pairing, administration, file-system browsing, HLS session management and visual
preview bundles are outside this harness.
