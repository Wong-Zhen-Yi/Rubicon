"""Click commands and interactive prompt for Rubicon."""

import json
import os
import shlex
import sys
from pathlib import Path
from urllib.parse import urlencode

import click

from cli_anything.rubicon.core.media import export_original
from cli_anything.rubicon.utils.repl_skin import ReplSkin
from cli_anything.rubicon.utils.rubicon_backend import BackendError, RubiconBackend

ID = click.IntRange(min=1, max=2**53 - 1)
FOLDER = click.Path(file_okay=False, path_type=Path)
OUTPUT = click.Path(dir_okay=False, path_type=Path)


def split_command(line, windows=os.name == "nt"):
    """Split a REPL line into arguments. On Windows, backslashes are path separators, not escapes."""
    if not windows:
        return shlex.split(line)
    lexer = shlex.shlex(line, posix=True)
    lexer.whitespace_split = True
    lexer.escape = ""
    lexer.commenters = ""
    return list(lexer)


class Session:
    def __init__(self, port, fixture_dir, json_output, dry_run, in_repl, parent=None):
        self.port = port
        self.fixture_dir = fixture_dir
        self.json_output = json_output
        self.dry_run = dry_run
        self.in_repl = in_repl
        # Each REPL command gets its own Session; the REPL's own one keeps the unlock token for locked folders.
        self._root = parent._root if isinstance(parent, Session) else self
        self._unlock = None

    @property
    def unlock(self):
        """The token that shows locked folders after `lock unlock`. Never printed."""
        return self._root._unlock

    @unlock.setter
    def unlock(self, token):
        self._root._unlock = token

    def backend(self):
        if self.port is None:
            raise BackendError("Pass --port for a separate local Rubicon fixture server.")
        if self.fixture_dir is None:
            raise BackendError("Pass --fixture-dir with the fixture server's RUBICON_DATA_DIR.")
        try:
            return RubiconBackend(self.port, self.fixture_dir, session=self)
        except ValueError as exc:
            raise BackendError(str(exc)) from exc

    def emit(self, result):
        click.echo(json.dumps(result, indent=None if self.json_output else 2))

    def call(self, path, method="GET", body=None):
        backend = self.backend()
        if method != "GET" and self.dry_run:
            self.emit({"dryRun": True, "method": method, "path": path, "body": body})
        else:
            self.emit(backend.json(method, path, body))

    def error(self, exc):
        if self.json_output:
            click.echo(json.dumps({"error": str(exc)}), err=True)
        else:
            click.echo(f"Error: {exc}", err=True)


class RubiconGroup(click.Group):
    def invoke(self, ctx):
        try:
            return super().invoke(ctx)
        except BackendError as exc:
            ctx.obj.error(exc)
            ctx.exit(1)


@click.group(cls=RubiconGroup, invoke_without_command=True)
@click.option("--port", type=click.IntRange(1, 65535), help="Port of the local fixture server.")
@click.option("--fixture-dir", type=FOLDER, help="RUBICON_DATA_DIR of the fixture server, checked before each command.")
@click.option("--json", "json_output", is_flag=True, help="Emit compact JSON.")
@click.option("--dry-run", is_flag=True, help="Describe mutations and exports without sending them.")
@click.pass_context
def cli(ctx, port, fixture_dir, json_output, dry_run):
    """Operate an isolated local Rubicon server."""
    ctx.obj = Session(port, fixture_dir, json_output, dry_run, in_repl=ctx.obj is not None, parent=ctx.obj)
    if ctx.invoked_subcommand is None:
        ctx.invoke(repl)


@cli.command()
@click.pass_obj
def status(session):
    """Check whether Rubicon trusts the local connection."""
    session.call("/api/me")


@cli.group()
def library():
    """Browse and manage libraries."""


@library.command("list")
@click.pass_obj
def list_libraries(session):
    """List libraries."""
    session.call("/api/libraries")


@library.command()
@click.argument("library_id", type=ID)
@click.pass_obj
def show(session, library_id):
    """Browse the movies, shows, photo albums or 3D model folders in a library."""
    session.call(f"/api/libraries/{library_id}")


@library.command()
@click.argument("name")
@click.argument("kind", type=click.Choice(["movies", "shows", "photos", "models"]))
@click.argument("folders", nargs=-1, required=True, type=FOLDER)
@click.pass_obj
def add(session, name, kind, folders):
    """Add library folders and queue a scan."""
    session.call("/api/libraries", "POST", {
        "name": name, "type": kind, "paths": [str(folder.absolute()) for folder in folders],
    })


@library.command()
@click.argument("library_id", type=ID)
@click.argument("name")
@click.argument("folders", nargs=-1, required=True, type=FOLDER)
@click.pass_obj
def update(session, library_id, name, folders):
    """Replace a library name and folder list and queue a scan."""
    session.call(f"/api/libraries/{library_id}", "PUT", {
        "name": name, "paths": [str(folder.absolute()) for folder in folders],
    })


@library.command()
@click.argument("library_id", type=ID)
@click.pass_obj
def remove(session, library_id):
    """Remove a library from the index."""
    session.call(f"/api/libraries/{library_id}", "DELETE")


@cli.group()
def scan():
    """Queue scans and check scanner status."""


@scan.command("status")
@click.pass_obj
def scan_status(session):
    """Read the current or most recent scan status."""
    session.call("/api/scan")


@scan.command()
@click.argument("library_id", required=False, type=ID)
@click.pass_obj
def start(session, library_id):
    """Queue a scan of one library or all libraries."""
    path = "/api/scan" if library_id is None else f"/api/libraries/{library_id}/scan"
    session.call(path, "POST")


@cli.command()
@click.pass_obj
def home(session):
    """Read home sections, including continue watching."""
    session.call("/api/home")


@cli.command()
@click.argument("query")
@click.pass_obj
def search(session, query):
    """Find movies, series and episodes by title."""
    session.call(f"/api/search?{urlencode({'q': query})}")


@cli.group()
def item():
    """Inspect media, plan playback and update watch state."""


@item.command("show")
@click.argument("item_id", type=ID)
@click.pass_obj
def show_item(session, item_id):
    """Inspect a movie or episode."""
    session.call(f"/api/items/{item_id}")


@item.command()
@click.argument("item_id", type=ID)
@click.option("--video-codecs", help="Comma-separated client video codecs.")
@click.option("--audio-codecs", help="Comma-separated client audio codecs.")
@click.option("--containers", help="Comma-separated client containers.")
@click.pass_obj
def plan(session, item_id, video_codecs, audio_codecs, containers):
    """Ask Rubicon how a client should play an item."""
    options = {"vc": video_codecs, "ac": audio_codecs, "containers": containers}
    query = urlencode({key: value for key, value in options.items() if value is not None})
    session.call(f"/api/items/{item_id}/plan?{query}")


@item.command()
@click.argument("item_id", type=ID)
@click.argument("output", type=OUTPUT)
@click.pass_obj
def export(session, item_id, output):
    """Save the original media bytes to a new local file."""
    backend = session.backend()
    if session.dry_run:
        session.emit({"dryRun": True, "itemId": item_id, "output": str(output)})
    else:
        session.emit(export_original(backend, item_id, output))


@item.command()
@click.argument("item_id", type=ID)
@click.argument("position", type=click.FloatRange(0, sys.float_info.max))
@click.pass_obj
def progress(session, item_id, position):
    """Record playback position in seconds."""
    if not 0 <= position <= sys.float_info.max:
        raise click.BadParameter("Enter a finite position.", param_hint="position")
    session.call(f"/api/items/{item_id}/progress", "POST", {"position": position})


@item.command("watched")
@click.argument("item_id", type=ID)
@click.argument("state", type=click.Choice(["yes", "no"]))
@click.pass_obj
def item_watched(session, item_id, state):
    """Set or clear watched status for a movie or episode."""
    session.call(f"/api/items/{item_id}/watched", "POST", {"watched": state == "yes"})


@cli.group()
def series():
    """Browse series and update series watch state."""


@series.command("show")
@click.argument("series_id", type=ID)
@click.pass_obj
def show_series(session, series_id):
    """List the seasons and episodes in a series."""
    session.call(f"/api/series/{series_id}")


@series.command("watched")
@click.argument("series_id", type=ID)
@click.argument("state", type=click.Choice(["yes", "no"]))
@click.pass_obj
def series_watched(session, series_id, state):
    """Set or clear watched status for the episodes in a series."""
    session.call(f"/api/series/{series_id}/watched", "POST", {"watched": state == "yes"})


@cli.group()
def lock():
    """Show folders locked with a PIN. An unlock lasts for this REPL session, until it is idle for 15 minutes."""


@lock.command("status")
@click.pass_obj
def lock_status(session):
    """List the locked folders this session has unlocked, and any wait after wrong PINs."""
    session.call("/api/lock")


@lock.command("unlock")
@click.option("--pin", prompt=True, hide_input=True, help="The folder's 6-digit PIN.")
@click.pass_obj
def lock_unlock(session, pin):
    """Show every locked folder that opens with this PIN."""
    session.call("/api/lock/unlock", "POST", {"pin": pin})


@lock.command("lock")
@click.argument("folder_id", required=False, type=ID)
@click.pass_obj
def lock_again(session, folder_id):
    """Hide one unlocked folder again, or all of them."""
    session.call("/api/lock/lock", "POST", {} if folder_id is None else {"id": folder_id})


@cli.command()
@click.pass_context
def repl(ctx):
    """Run commands interactively with the current global options."""
    session = ctx.obj
    if session.in_repl:
        raise click.UsageError("Already in the Rubicon REPL.")
    skin = ReplSkin("rubicon", version="0.1.0", history_file=os.devnull)
    interactive = sys.stdin.isatty() and not session.json_output
    prompt = None
    if interactive:
        skin.print_banner()
        prompt = skin.create_prompt_session(persist_history=False)

    options = []
    if session.port is not None:
        options.extend(["--port", str(session.port)])
    if session.fixture_dir is not None:
        options.extend(["--fixture-dir", str(session.fixture_dir)])
    if session.json_output:
        options.append("--json")
    if session.dry_run:
        options.append("--dry-run")

    while True:
        try:
            line = skin.get_input(prompt) if interactive else input()
            if not line.strip():
                continue
            if line.strip() in {"exit", "quit"}:
                break
            if line.strip() == "help" and interactive:
                skin.help({name: cmd.short_help or cmd.help for name, cmd in cli.commands.items()})
                continue
            cli.main([*options, *split_command(line)], standalone_mode=False, obj=session)
        except (EOFError, KeyboardInterrupt):
            break
        except (BackendError, click.ClickException, ValueError) as exc:
            session.error(exc)
    if interactive:
        skin.print_goodbye()


def main():
    cli(prog_name="cli-anything-rubicon")


if __name__ == "__main__":
    main()
