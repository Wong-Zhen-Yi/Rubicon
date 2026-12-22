# CLI-Anything for Rubicon

Use Rubicon's HTTP API to manage synthetic libraries, browse photos and 3D
models, inspect playback plans and sessions, record watch state, inspect
settings/activity/upscaling/translation, and export original media. The client
supports an interactive prompt, piped batch REPL, and one-shot commands.

## Install

Use Python 3.10 or newer. The Rubicon checkout requires Node.js 24 or newer
and FFmpeg and FFprobe on PATH. The integration test also needs the
`libx264` encoder.

From the checkout root on Linux or macOS:

```sh
python3 -m venv agent-harness/.venv
. agent-harness/.venv/bin/activate
python -m pip install -e './agent-harness[test]'
```

On Windows PowerShell:

```powershell
py -m venv agent-harness/.venv
& agent-harness/.venv/Scripts/python.exe -m pip install -e './agent-harness[test]'
$env:Path = "$(Resolve-Path agent-harness/.venv/Scripts);$env:Path"
```

## Start a fixture server

Use a new scratch data directory and synthetic media only. The fastest way from
the checkout root is:

```sh
npm run fixture -- --seed
```

It prints `{ "url": ..., "port": ..., "dataDir": ..., "mediaDir": ... }` on a
single JSON line and cleans up all temporary files when stopped. Or start a
server manually on a loopback port other than `8420`:

```sh
fixture_dir=$(mktemp -d)
mkdir "$fixture_dir/movies"
ffmpeg -nostdin -f lavfi -i color=c=blue:s=96x64:r=24:d=2 \
  -c:v libx264 -pix_fmt yuv420p "$fixture_dir/movies/Harness Film (2001).mp4"
node src/main.ts --no-update --host 127.0.0.1 --port 18420 --data-dir "$fixture_dir/data"
```

## Global options

Put global options before the subcommand (or set environment variables):

- `--port` / `RUBICON_CLI_PORT`: loopback fixture server port (never `8420`)
- `--fixture-dir` / `RUBICON_FIXTURE_DIR`: fixture server's `RUBICON_DATA_DIR`, verified once per backend instance before sending requests
- `--json` / `RUBICON_CLI_JSON`: emit compact JSON on stdout and structured JSON errors on stderr (without `--json`, results render as readable tables/summaries)
- `--timeout` / `RUBICON_CLI_TIMEOUT`: HTTP timeout in seconds (default `30.0`)
- `--dry-run`: print proposed mutations and exports without sending them

Every request sends `X-Rubicon-Agent: cli-anything-rubicon` and
`X-Requested-With: cli-anything-rubicon`. The CLI has no `lock unlock` command
and never reads or unlocks PIN-locked folders.

## Commands

| Command | Purpose |
| --- | --- |
| `status` | Check local trust |
| `library list`, `library show ID [--sort] [--order]` | Browse libraries |
| `library add NAME movies\|shows\|photos\|models [FOLDER...] [--whole-computer]` | Add folders and queue a scan |
| `library update ID NAME [FOLDER...] [--whole-computer]`, `library remove ID` | Update or remove a library |
| `scan status`, `scan start [LIBRARY_ID] [--confirm-empty]` | Read scanner status or queue a rescan |
| `home`, `search QUERY` | Browse home sections or search titles |
| `item show ID`, `item chapters ID`, `series show ID` | Inspect a movie, episode, chapters, or series |
| `item plan ID` | Plan playback (`--video-codecs`, `--audio-codecs`, `--containers`, `--format`, `--audio`, `--burn`, `--max-height`, `--start`, `--force-transcode`) |
| `item export ID OUTPUT` | Atomically save original media to a new file |
| `item progress ID SECONDS [--duration SECONDS]` | Record playback position |
| `item watched ID yes\|no`, `series watched ID yes\|no [--season N]` | Change watched status |
| `album show ID [--offset] [--limit]` | Browse photos or 3D models in an album |
| `photo list LIB_ID`, `photo show ID`, `photo export ID OUTPUT [--full \| --thumb s\|m]` | Browse and export synthetic photos |
| `model list LIB_ID`, `model show ID`, `model download ID OUTPUT` | Browse and download synthetic 3D models |
| `play start ITEM_ID [...]`, `play status SID`, `play stop SID` | Manage playback sessions (including `--upscale/--no-upscale`, `--upscale-preset`, `--upscale-target`) |
| `activity status\|pause\|resume\|retry` | Inspect or control background jobs |
| `settings get`, `settings set KEY VALUE` | Inspect or update server settings |
| `upscale status` | Inspect GPU upscaling capabilities, preset, target, and shaders |
| `translate status\|start\|models` | Inspect/start local Hermes `llama-server` title translation and list models |
| `devices list`, `devices remove ID` | List or unpair devices |
| `lock status`, `lock lock [FOLDER_ID] [--library LIB_ID]` | Read lock status or re-lock folders/libraries |
| `repl [--fail-fast]` | Interactive or piped REPL (default with no subcommand; exits non-zero if any piped command fails) |

```sh
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json library add Fixture movies /absolute/scratch/movies
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json scan status
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json search 'Harness Film'
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --dry-run item watched 1 yes
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data"
```

## Tests

Run from the checkout root with the virtual environment on PATH:

```sh
CLI_ANYTHING_FORCE_INSTALLED=1 python -m pytest agent-harness/cli_anything/rubicon/tests -v
```

Tests generate synthetic media in temporary directories and start their own
loopback fixture server. See [test plan](tests/TEST.md).
