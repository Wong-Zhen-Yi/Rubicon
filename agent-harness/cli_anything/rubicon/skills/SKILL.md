---
name: cli-anything-rubicon
description: Use the Rubicon CLI to manage synthetic media libraries, inspect playback decisions, update watch state, and save original media from an isolated local server.
---

# Rubicon CLI

Install from the Rubicon checkout with Python 3.10+ in a virtual environment.
The backend needs Node.js 24+, FFmpeg, and FFprobe on PATH.

```sh
python -m pip install -e ./agent-harness
```

Use synthetic media only. Start your own Rubicon server with
`RUBICON_DATA_DIR` set to a new scratch directory, `RUBICON_HOST=127.0.0.1`,
and `RUBICON_PORT` set to an unused port other than 8420. Run
`node src/main.ts --no-update` with those variables set. Pass the same data
directory to every CLI call as `--fixture-dir`. The CLI checks that the server
on `--port` stores its data there before sending any request, so a live server
on the same port is refused. Keep library paths,
titles, watch state, and exports local. Never point the CLI at a live library
or reuse the user's server or data directory.

| Commands | Purpose |
| --- | --- |
| `status` | Check local trust |
| `library list`, `library show ID` | List and browse libraries |
| `library add NAME KIND FOLDER...` | Register synthetic folders as `movies`, `shows`, `photos` or `models` |
| `library update ID NAME FOLDER...`, `library remove ID` | Change or remove library entries |
| `scan start [LIBRARY_ID]`, `scan status` | Queue a scan or read its status |
| `home`, `search QUERY` | Read home sections or look up titles |
| `item show ID`, `series show ID` | Inspect items and episodes |
| `item plan ID`, `item export ID OUTPUT` | Plan playback or save original media |
| `item progress ID SECONDS` | Set playback position |
| `item watched ID STATE`, `series watched ID STATE` | Set watched state with `yes` or `no` |
| `lock status`, `lock unlock --pin PIN`, `lock lock [FOLDER_ID]` | Show folders locked with a PIN for the rest of the REPL session, or hide them again |
| `repl` | Run interactively, also the default without a subcommand |

```sh
fixture_dir=/absolute/scratch   # RUBICON_DATA_DIR="$fixture_dir/data"
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json status
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json library add Fixture movies /absolute/scratch/movies
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json scan status
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json search 'Harness Film'
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json item plan 1 --video-codecs h264 --containers mp4
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json --dry-run item watched 1 yes
```

Use IDs from the server's response in later commands. Poll scan status until
`running` is false and check `errors`. Put global flags before the subcommand.
`--json` produces compact JSON on stdout and an error object on stderr for
backend failures. In the REPL on Windows, backslashes stay in paths; quote
paths that contain spaces. Click help and usage errors are text. `--dry-run` describes
write and export operations without making those requests. Export requires a
new file path on a filesystem that supports hard links.
