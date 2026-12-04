# CLI-Anything for Rubicon

Use Rubicon's HTTP API to manage synthetic libraries, search the index,
inspect playback plans, record watch state, and export original media.
The client supports an interactive prompt and one-shot commands.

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

Use a new scratch data directory and synthetic media only. Choose an unused
loopback port other than 8420 and put it in `RUBICON_PORT`. For example, from
the checkout root in a separate POSIX terminal:

```sh
fixture_dir=$(mktemp -d)
mkdir "$fixture_dir/movies"
ffmpeg -nostdin -f lavfi -i color=c=blue:s=96x64:r=24:d=2 \
  -c:v libx264 -pix_fmt yuv420p "$fixture_dir/movies/Harness Film (2001).mp4"
RUBICON_DATA_DIR="$fixture_dir/data" RUBICON_HOST=127.0.0.1 RUBICON_PORT=18420 \
  node src/main.ts --no-update
```

On Windows, set the same three variables with `$env:RUBICON_DATA_DIR`,
`$env:RUBICON_HOST`, and `$env:RUBICON_PORT` in a dedicated PowerShell
session before running `node src/main.ts --no-update`. Point the data
directory at a new scratch location. Stop the fixture server with Ctrl+C.

## Commands

Put global options before the command. `--port` selects the local fixture
server and `--fixture-dir` names its `RUBICON_DATA_DIR`. Before sending any
request, the CLI checks that the server on that port stores its data in that
directory, and refuses it otherwise. `--json` emits compact JSON, and `--dry-run` prints proposed mutations
and exports without making those requests. Add `--help` to any command or group
to see its arguments.

| Command | Purpose |
| --- | --- |
| `status` | Check local trust |
| `library list`, `library show ID` | Browse libraries |
| `library add NAME movies\|shows FOLDER...` | Add folders and queue a scan |
| `library update ID NAME FOLDER...`, `library remove ID` | Update or remove the index entry |
| `scan status`, `scan start [LIBRARY_ID]` | Read scanner status or queue a rescan |
| `home`, `search QUERY` | Browse home sections or search titles |
| `item show ID`, `series show ID` | Inspect a movie, episode, or series |
| `item plan ID` | Get a playback decision with optional `--video-codecs`, `--audio-codecs`, and `--containers` |
| `item export ID OUTPUT` | Save original media to a new file |
| `item progress ID SECONDS` | Record playback position |
| `item watched ID yes\|no`, `series watched ID yes\|no` | Change watched status |
| `repl` | Enter the interactive prompt, also the default with no subcommand |

```sh
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json library add Fixture movies /absolute/scratch/movies
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json scan status
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --json search 'Harness Film'
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data" --dry-run item watched 1 yes
cli-anything-rubicon --port 18420 --fixture-dir "$fixture_dir/data"
```

Poll `scan status` until `running` is false and inspect `errors` before
using scan results. Use returned IDs in later commands. The REPL accepts
shell-style quoting (on Windows, backslashes are kept as path separators), keeps global options for the prompt's lifetime, and
writes no command history to disk. The module entry point is
`python -m cli_anything.rubicon`.

JSON mode emits one result per command on stdout. Backend failures go to
stderr as an `error` object and exit with status 1 in one-shot mode.
Click prints help and usage errors as text.

## Tests and limitations

Run from the checkout root with the virtual environment on PATH:

```sh
CLI_ANYTHING_FORCE_INSTALLED=1 python -m pytest agent-harness/cli_anything/rubicon/tests -v
```

For PowerShell, set `$env:CLI_ANYTHING_FORCE_INSTALLED = '1'` before running
the Python command. Tests generate media in temporary directories and start
their own loopback instance. See [test plan and results](tests/TEST.md).

The client needs a server that trusts local requests. Keep fixture data and
command output local. The CLI compares the server's data directory with
`--fixture-dir` once per session before any request. Export needs a destination
filesystem with hard-link support to publish a complete file without
overwriting an existing one. Playback planning and original-file export
are supported. Interactive video playback, transcoded export, pairing,
server settings, and undo are outside the CLI.
