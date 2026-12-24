---
name: cli-anything-rubicon
description: Use the Rubicon CLI to manage synthetic media libraries, inspect playback decisions and sessions, browse photos and 3D models, update watch state, inspect settings/activity/upscaling/translation, and export synthetic media from an isolated local server.
---

# Rubicon CLI

Install from the Rubicon checkout with Python 3.10+ in a virtual environment.
The backend needs Node.js 24+, FFmpeg, and FFprobe on PATH.

```sh
python -m pip install -e ./agent-harness
```

## Privacy and locked-folder rules

Use synthetic media only. The easiest way to launch a clean isolated fixture server is:

```sh
npm run fixture -- --seed
```

It creates an `mkdtemp` data directory and seeded synthetic media directory on a random loopback port other than `8420` and prints one JSON line `{ url, port, dataDir, mediaDir }`. Alternatively, start `node src/main.ts --no-update --host 127.0.0.1 --port 18420 --data-dir "$fixture_dir/data"`.

Pass the fixture server's port (`--port` or `RUBICON_CLI_PORT`) and data directory (`--fixture-dir` or `RUBICON_FIXTURE_DIR`). Before sending any command, the CLI verifies that the server's `dataDir` matches `--fixture-dir` (cached once per REPL session) and refuses any mismatched server without echoing its path. Never point the CLI at port `8420`, a live library, or the user's data directory.

**Locked folders are off-limits:** Every request sends `X-Rubicon-Agent: cli-anything-rubicon` and `X-Requested-With: cli-anything-rubicon`. The CLI intentionally has **no `lock unlock` command** and never stores or sends unlock tokens. The server rejects agent unlock/reset attempts with `403 AGENT_FORBIDDEN` and keeps locked folders hidden (`404`).

## Global options & environment variables

Put global flags before the subcommand:

| Option | Env var | Default | Purpose |
| --- | --- | --- | --- |
| `--port` | `RUBICON_CLI_PORT` | — | Loopback port (1–65535, never 8420) |
| `--fixture-dir` | `RUBICON_FIXTURE_DIR` | — | Fixture server `RUBICON_DATA_DIR` |
| `--json` | `RUBICON_CLI_JSON` | off | Emit compact JSON on stdout and structured JSON errors on stderr |
| `--timeout` | `RUBICON_CLI_TIMEOUT` | `30.0` | HTTP request timeout in seconds |
| `--dry-run` | — | off | Describe mutations and exports without sending them |

Without `--json`, output is formatted as readable tables and key-value summaries.

## Commands

| Commands | Purpose |
| --- | --- |
| `status` | Check local connection trust (`GET /api/me`) |
| `library list`, `library show ID [--sort KEY] [--order asc\|desc]` | List and browse libraries |
| `library add NAME KIND [FOLDER...] [--whole-computer]` | Register synthetic folders (`movies`, `shows`, `photos`, `models`) |
| `library update ID NAME [FOLDER...] [--whole-computer]`, `library remove ID` | Update or remove a library |
| `scan status`, `scan start [LIBRARY_ID] [--confirm-empty]` | Read scanner status or queue a scan |
| `home`, `search QUERY` | Read home sections or search titles |
| `item show ID`, `item chapters ID` | Inspect a movie/episode or list its chapters |
| `item plan ID [--video-codecs] [--audio-codecs] [--containers] [--format] [--audio] [--burn] [--max-height] [--start] [--force-transcode]` | Inspect playback decision |
| `item export ID OUTPUT` | Atomically save original media bytes to a new file |
| `item progress ID SECONDS [--duration SECONDS]` | Record playback position |
| `item watched ID yes\|no`, `series show ID`, `series watched ID yes\|no [--season N]` | Inspect series and update watch state |
| `album show ID [--offset N] [--limit N]` | Browse photos or 3D models inside an album |
| `photo list LIB_ID [--offset N] [--limit N]`, `photo show ID [--in album\|all]`, `photo export ID OUTPUT [--full \| --thumb s\|m]` | Browse and export synthetic photos |
| `model list LIB_ID [--offset N] [--limit N]`, `model show ID [--in album\|all]`, `model download ID OUTPUT`, `model thumb ID OUTPUT [--animated]` | Browse and download synthetic 3D models and thumbnails |
| `model render FILE [-o OUT] [--views iso,front,right,top] [--sheet] [--layout grid\|row] [--columns N] [--no-labels] [--size N] [--focus NAMES] [--y-range MIN,MAX] [--target X,Y,Z] [--zoom K] [--only NAMES] [--hide NAMES] [--frame N] [--view-layer NAME] [--wireframe] [--rig] [--grid] [--bg COLOR] [--turntable]`, `model inspect FILE [--frame N] [--view-layer NAME]` | Photograph or inspect any local 3D model directly (no server needed) |
| `play start ITEM_ID [--transport] [--format] [--max-height] [--start] [--upscale/--no-upscale] [--upscale-preset] [--upscale-target]`, `play status SID`, `play stop SID` | Start, inspect, and stop playback sessions |
| `activity status`, `activity pause`, `activity resume`, `activity retry` | Inspect or control background scans, captions, and translation |
| `settings get`, `settings set KEY VALUE` | Inspect or update server settings (typed bool/int/JSON/string) |
| `upscale status` | Check GPU upscaling availability, preset, target, and shaders |
| `translate status`, `translate start`, `translate models [--url URL]` | Inspect/trigger local Hermes `llama-server` title translation and list models |
| `devices list`, `devices remove ID` | List or unpair paired devices |
| `lock status`, `lock lock [FOLDER_ID] [--library LIB_ID]` | Inspect lock status or re-lock folders/libraries (never unlocks) |
| `repl [--fail-fast]` | Run commands interactively or piped (exits `1` if any piped command fails) |

## Direct 3D model photography (CLI & MCP)

Agents can photograph any local 3D model (`.glb`, `.gltf`, `.obj`, `.stl`, `.ply`, `.fbx`, `.dae`, `.3mf`, `.usdz`, `.blend`, etc.) directly using Rubicon's studio-lit Three.js renderer without starting a library server:

```sh
# Node CLI (zero Python deps)
npm run render -- /path/to/model.glb --views iso,front,right,top --sheet -o /tmp/sheet.png
npm run render -- /path/to/model.glb --turntable -o /tmp/spin.gif

# Python CLI (no --port or --fixture-dir needed)
cli-anything-rubicon --json model render /path/to/model.glb --views iso,front,right,top --sheet -o /tmp/sheet.png
cli-anything-rubicon --json model inspect /path/to/model.glb

# MCP stdio server (tools: render_3d_model, render_3d_turntable, inspect_3d_model)
node src/mcp.ts
```

## Examples

```sh
export RUBICON_CLI_PORT=18420
export RUBICON_FIXTURE_DIR="/absolute/scratch/data"
export RUBICON_CLI_JSON=1

cli-anything-rubicon status
cli-anything-rubicon library add Fixture movies /absolute/scratch/movies
cli-anything-rubicon scan status
cli-anything-rubicon search 'Harness Film'
cli-anything-rubicon item plan 1 --video-codecs h264 --containers mp4
cli-anything-rubicon play start 1 --upscale --upscale-preset sharp --upscale-target 1440
cli-anything-rubicon upscale status
cli-anything-rubicon --dry-run item watched 1 yes
```

Use IDs from server responses in subsequent commands. Poll `scan status` until
`running` is false and check `errors`. In `--json` mode, backend failures emit
`{"error": "...", "status": ..., "code": "..."}` on stderr (exit `1`), and
Click usage/parameter errors emit `{"error": "...", "code": "USAGE_ERROR"}` on
stderr (exit `2`). In piped `repl` mode, the process exits `1` if any command
fails (`--fail-fast` stops immediately on the first error). In the REPL on
Windows, backslashes stay in paths; quote paths that contain spaces. Exports
require a new file path on a filesystem that supports hard links.
