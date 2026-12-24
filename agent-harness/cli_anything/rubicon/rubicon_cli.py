"""Click commands and interactive prompt for Rubicon."""

import json
import math
import os
from pathlib import Path
import shlex
import sys
from urllib.parse import urlencode

import click

from cli_anything.rubicon.core.media import (
    download_model,
    export_model_thumb,
    export_original,
    export_photo,
    inspect_local_model,
    render_local_model,
)
from cli_anything.rubicon.utils.repl_skin import ReplSkin, format_result
from cli_anything.rubicon.utils.rubicon_backend import BackendError, RubiconBackend

ID = click.IntRange(min=1, max=2**53 - 1)
FOLDER = click.Path(file_okay=False, path_type=Path)
OUTPUT = click.Path(dir_okay=False, path_type=Path)
OFFSET = click.IntRange(min=0)
LIMIT = click.IntRange(min=1, max=500)


def split_command(line, windows=os.name == "nt"):
    """Split a REPL line into arguments. On Windows, backslashes are path separators, not escapes."""
    if not windows:
        return shlex.split(line)
    lexer = shlex.shlex(line, posix=True)
    lexer.whitespace_split = True
    lexer.escape = ""
    lexer.commenters = ""
    return list(lexer)


def _with_query(path: str, params: dict) -> str:
    filtered = {k: v for k, v in params.items() if v is not None}
    if not filtered:
        return path
    return f"{path}?{urlencode(filtered)}"


def _split_csv(value: str | None) -> list[str] | None:
    if value is None:
        return None
    return [part.strip() for part in value.split(",") if part.strip()]


def _parse_setting_value(raw: str):
    """Parse a CLI setting value safely into bool, int, float, JSON, or string."""
    lowered = raw.strip().lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    if lowered == "null":
        return None
    # Strict integer / JSON parsing for numbers, lists, objects, or quoted strings.
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, float) and not math.isfinite(parsed):
            return raw
        return parsed
    except ValueError:
        return raw


def _wants_json(args) -> bool:
    env_flag = os.environ.get("RUBICON_CLI_JSON", "").strip().lower()
    if env_flag in {"1", "true", "yes", "on"}:
        return True
    if not args:
        return False
    for token in args:
        if token == "--":
            break
        if token == "--json":
            return True
    return False


class Session:
    def __init__(self, port, fixture_dir, json_output, dry_run, timeout, in_repl, parent=None):
        self.port = port
        self.fixture_dir = fixture_dir
        self.json_output = json_output
        self.dry_run = dry_run
        self.timeout = timeout
        self.in_repl = in_repl
        # Each REPL command gets its own Session; the root session caches the verified backend.
        self._root = parent._root if isinstance(parent, Session) else self
        if self._root is self:
            self._backend_cache = None

    def backend(self) -> RubiconBackend:
        if self.port is None:
            raise BackendError("Pass --port (or set RUBICON_CLI_PORT) for a separate local Rubicon fixture server.")
        if self.fixture_dir is None:
            raise BackendError("Pass --fixture-dir (or set RUBICON_FIXTURE_DIR) with the fixture server's RUBICON_DATA_DIR.")
        key = (self.port, str(self.fixture_dir), self.timeout)
        cached = getattr(self._root, "_backend_cache", None)
        if cached is not None and cached[0] == key:
            return cached[1]
        try:
            backend = RubiconBackend(self.port, self.fixture_dir, timeout=self.timeout)
        except ValueError as exc:
            raise BackendError(str(exc)) from exc
        self._root._backend_cache = (key, backend)
        return backend

    def emit(self, result):
        if self.json_output:
            click.echo(json.dumps(result))
        else:
            click.echo(format_result(result))

    def call(self, path: str, method: str = "GET", body=None):
        backend = self.backend()
        if method != "GET" and self.dry_run:
            self.emit({"dryRun": True, "method": method, "path": path, "body": body})
        else:
            self.emit(backend.json(method, path, body))

    def error(self, exc):
        if self.json_output:
            if isinstance(exc, BackendError):
                payload = exc.to_dict()
            elif isinstance(exc, click.ClickException):
                payload = {"error": exc.format_message(), "code": "USAGE_ERROR"}
            else:
                payload = {"error": str(exc)}
            click.echo(json.dumps(payload), err=True)
        else:
            message = exc.format_message() if isinstance(exc, click.ClickException) else str(exc)
            click.echo(f"Error: {message}", err=True)


class RubiconGroup(click.Group):
    def main(self, args=None, prog_name=None, complete_var=None, standalone_mode=True, **extra):
        effective_args = list(sys.argv[1:]) if args is None else list(args)
        if not standalone_mode:
            return super().main(
                args=effective_args,
                prog_name=prog_name,
                complete_var=complete_var,
                standalone_mode=False,
                **extra,
            )
        try:
            rv = super().main(
                args=effective_args,
                prog_name=prog_name,
                complete_var=complete_var,
                standalone_mode=False,
                **extra,
            )
            if isinstance(rv, int) and rv != 0:
                sys.exit(rv)
            return rv
        except click.exceptions.Exit as exc:
            sys.exit(exc.exit_code)
        except click.ClickException as exc:
            if _wants_json(effective_args):
                click.echo(json.dumps({"error": exc.format_message(), "code": "USAGE_ERROR"}), err=True)
            else:
                exc.show()
            sys.exit(exc.exit_code)
        except click.Abort:
            click.echo("Aborted!", err=True)
            sys.exit(1)

    def invoke(self, ctx):
        try:
            return super().invoke(ctx)
        except BackendError as exc:
            ctx.obj.error(exc)
            ctx.exit(1)
        except click.ClickException as exc:
            if isinstance(ctx.obj, Session) and ctx.obj.json_output:
                ctx.obj.error(exc)
                ctx.exit(exc.exit_code)
            raise


@click.group(cls=RubiconGroup, invoke_without_command=True)
@click.option("--port", type=click.IntRange(1, 65535), envvar="RUBICON_CLI_PORT",
              help="Port of the local fixture server.")
@click.option("--fixture-dir", type=FOLDER, envvar="RUBICON_FIXTURE_DIR",
              help="RUBICON_DATA_DIR of the fixture server, verified before requests.")
@click.option("--json", "json_output", is_flag=True, envvar="RUBICON_CLI_JSON",
              help="Emit compact JSON.")
@click.option("--timeout", type=click.FloatRange(min=0.1, max=3600.0), default=30.0, show_default=True,
              envvar="RUBICON_CLI_TIMEOUT", help="HTTP timeout in seconds.")
@click.option("--dry-run", is_flag=True, help="Describe mutations and exports without sending them.")
@click.pass_context
def cli(ctx, port, fixture_dir, json_output, timeout, dry_run):
    """Operate an isolated local Rubicon server."""
    ctx.obj = Session(
        port, fixture_dir, json_output, dry_run, timeout,
        in_repl=ctx.obj is not None, parent=ctx.obj,
    )
    if ctx.invoked_subcommand is None:
        ctx.invoke(repl)


@cli.command()
@click.pass_obj
def status(session):
    """Check whether Rubicon trusts the local connection."""
    session.call("/api/me")


# ---- Libraries -------------------------------------------------------------------------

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
@click.option("--sort", help="Sort key (for example: title, year, added, watched).")
@click.option("--order", type=click.Choice(["asc", "desc"]), help="Sort direction.")
@click.pass_obj
def show(session, library_id, sort, order):
    """Browse the movies, shows, photo albums or 3D model folders in a library."""
    session.call(_with_query(f"/api/libraries/{library_id}", {"sort": sort, "order": order}))


@library.command()
@click.argument("name")
@click.argument("kind", type=click.Choice(["movies", "shows", "photos", "models"]))
@click.argument("folders", nargs=-1, type=FOLDER)
@click.option("--whole-computer", is_flag=True, help="Scan the whole computer (photos and models libraries only).")
@click.pass_obj
def add(session, name, kind, folders, whole_computer):
    """Add library folders and queue a scan."""
    if whole_computer and kind not in {"photos", "models"}:
        raise click.UsageError("--whole-computer is only supported for photos and models libraries.")
    if not whole_computer and not folders:
        raise click.UsageError("Provide at least one folder, or pass --whole-computer.")
    body = {
        "name": name,
        "type": kind,
        "paths": [] if whole_computer else [str(folder.absolute()) for folder in folders],
    }
    if whole_computer:
        body["wholeComputer"] = True
    session.call("/api/libraries", "POST", body)


@library.command()
@click.argument("library_id", type=ID)
@click.argument("name")
@click.argument("folders", nargs=-1, type=FOLDER)
@click.option("--whole-computer", is_flag=True, help="Switch a photos or models library to whole-computer scanning.")
@click.pass_obj
def update(session, library_id, name, folders, whole_computer):
    """Replace a library name and folder list and queue a scan."""
    if not whole_computer and not folders:
        raise click.UsageError("Provide at least one folder, or pass --whole-computer.")
    body = {
        "name": name,
        "paths": [] if whole_computer else [str(folder.absolute()) for folder in folders],
    }
    if whole_computer:
        body["wholeComputer"] = True
    session.call(f"/api/libraries/{library_id}", "PUT", body)


@library.command()
@click.argument("library_id", type=ID)
@click.pass_obj
def remove(session, library_id):
    """Remove a library from the index."""
    session.call(f"/api/libraries/{library_id}", "DELETE")


# ---- Scans -----------------------------------------------------------------------------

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
@click.option("--confirm-empty", is_flag=True, help="Confirm pruning an empty root when scanning one library.")
@click.pass_obj
def start(session, library_id, confirm_empty):
    """Queue a scan of one library or all libraries."""
    if confirm_empty and library_id is None:
        raise click.UsageError("--confirm-empty requires a LIBRARY_ID.")
    if library_id is None:
        session.call("/api/scan", "POST")
    else:
        body = {"confirmEmpty": True} if confirm_empty else None
        session.call(f"/api/libraries/{library_id}/scan", "POST", body)


# ---- Discovery -------------------------------------------------------------------------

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
    session.call(_with_query("/api/search", {"q": query}))


# ---- Items & Series --------------------------------------------------------------------

@cli.group()
def item():
    """Inspect media, plan playback and update watch state."""


@item.command("show")
@click.argument("item_id", type=ID)
@click.pass_obj
def show_item(session, item_id):
    """Inspect a movie or episode."""
    session.call(f"/api/items/{item_id}")


@item.command("chapters")
@click.argument("item_id", type=ID)
@click.pass_obj
def item_chapters(session, item_id):
    """List chapter markers for a movie or episode."""
    session.call(f"/api/items/{item_id}/chapters")


@item.command()
@click.argument("item_id", type=ID)
@click.option("--video-codecs", help="Comma-separated client video codecs.")
@click.option("--audio-codecs", help="Comma-separated client audio codecs.")
@click.option("--containers", help="Comma-separated client containers.")
@click.option("--format", "fmt", type=click.Choice(["mp4", "webm", "hls"]), help="Target transcode container format.")
@click.option("--audio", type=click.IntRange(min=0), help="Audio stream index.")
@click.option("--burn", help="Bitmap subtitle track key to burn in.")
@click.option("--max-height", type=click.IntRange(144, 4320), help="Maximum output height in pixels.")
@click.option("--start", type=float, help="Start position in seconds.")
@click.option("--force-transcode", is_flag=True, help="Force transcoding instead of direct play.")
@click.pass_obj
def plan(session, item_id, video_codecs, audio_codecs, containers, fmt, audio, burn, max_height, start, force_transcode):
    """Ask Rubicon how a client should play an item."""
    if start is not None and (not math.isfinite(start) or start < 0):
        raise click.BadParameter("Enter a finite non-negative start time.", param_hint="--start")
    params = {
        "vc": video_codecs,
        "ac": audio_codecs,
        "containers": containers,
        "format": fmt,
        "audio": audio,
        "burn": burn,
        "maxHeight": max_height,
        "start": start,
        "forceTranscode": "1" if force_transcode else None,
    }
    session.call(_with_query(f"/api/items/{item_id}/plan", params))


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
@click.argument("position", type=float)
@click.option("--duration", type=float, help="Optional media duration in seconds.")
@click.pass_obj
def progress(session, item_id, position, duration):
    """Record playback position in seconds."""
    if not math.isfinite(position) or position < 0:
        raise click.BadParameter("Enter a finite non-negative position.", param_hint="position")
    if duration is not None and (not math.isfinite(duration) or duration < 0):
        raise click.BadParameter("Enter a finite non-negative duration.", param_hint="--duration")
    body = {"position": position}
    if duration is not None:
        body["duration"] = duration
    session.call(f"/api/items/{item_id}/progress", "POST", body)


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
@click.option("--season", type=click.IntRange(min=0), help="Limit watch update to a single season number.")
@click.pass_obj
def series_watched(session, series_id, state, season):
    """Set or clear watched status for the episodes in a series."""
    body: dict = {"watched": state == "yes"}
    if season is not None:
        body["season"] = season
    session.call(f"/api/series/{series_id}/watched", "POST", body)


# ---- Albums, Photos & 3D Models --------------------------------------------------------

@cli.group()
def album():
    """Browse photo and 3D model albums."""


@album.command("show")
@click.argument("album_id", type=ID)
@click.option("--offset", type=OFFSET, help="Item offset (0 or more).")
@click.option("--limit", type=LIMIT, help="Page size (1-500).")
@click.pass_obj
def show_album(session, album_id, offset, limit):
    """List the photos or 3D models inside an album."""
    session.call(_with_query(f"/api/albums/{album_id}", {"offset": offset, "limit": limit}))


@cli.group()
def photo():
    """Browse and export photos."""


@photo.command("list")
@click.argument("library_id", type=ID)
@click.option("--offset", type=OFFSET, help="Item offset (0 or more).")
@click.option("--limit", type=LIMIT, help="Page size (1-500).")
@click.pass_obj
def list_photos(session, library_id, offset, limit):
    """List photos in a photos library (All Photos timeline)."""
    session.call(_with_query(f"/api/libraries/{library_id}/photos", {"offset": offset, "limit": limit}))


@photo.command("show")
@click.argument("photo_id", type=ID)
@click.option("--in", "scope", type=click.Choice(["album", "all"]), help="Navigation context for previous/next.")
@click.pass_obj
def show_photo(session, photo_id, scope):
    """Inspect a photo and its metadata."""
    session.call(_with_query(f"/api/photos/{photo_id}", {"in": scope}))


@photo.command("export")
@click.argument("photo_id", type=ID)
@click.argument("output", type=OUTPUT)
@click.option("--full", is_flag=True, help="Export the original full-resolution photo (default).")
@click.option("--thumb", type=click.Choice(["s", "m"]), help="Export a JPEG thumbnail ('s' or 'm').")
@click.pass_obj
def photo_export(session, photo_id, output, full, thumb):
    """Save a photo or its thumbnail to a new local file."""
    if full and thumb is not None:
        raise click.UsageError("Pass either --full or --thumb, not both.")
    backend = session.backend()
    if session.dry_run:
        session.emit({"dryRun": True, "photoId": photo_id, "thumb": thumb, "output": str(output)})
    else:
        session.emit(export_photo(backend, photo_id, output, thumb=thumb))


@cli.group()
def model():
    """Browse and download 3D models."""


@model.command("list")
@click.argument("library_id", type=ID)
@click.option("--offset", type=OFFSET, help="Item offset (0 or more).")
@click.option("--limit", type=LIMIT, help="Page size (1-500).")
@click.pass_obj
def list_models(session, library_id, offset, limit):
    """List 3D models in a models library (All Models view)."""
    session.call(_with_query(f"/api/libraries/{library_id}/models", {"offset": offset, "limit": limit}))


@model.command("show")
@click.argument("model_id", type=ID)
@click.option("--in", "scope", type=click.Choice(["album", "all"]), help="Navigation context for previous/next.")
@click.pass_obj
def show_model(session, model_id, scope):
    """Inspect a 3D model."""
    session.call(_with_query(f"/api/models/{model_id}", {"in": scope}))


@model.command("download")
@click.argument("model_id", type=ID)
@click.argument("output", type=OUTPUT)
@click.pass_obj
def model_download(session, model_id, output):
    """Save a 3D model file to a new local path."""
    backend = session.backend()
    if session.dry_run:
        session.emit({"dryRun": True, "modelId": model_id, "output": str(output)})
    else:
        session.emit(download_model(backend, model_id, output))


@model.command("thumb")
@click.argument("model_id", type=ID)
@click.argument("output", type=OUTPUT)
@click.option("--animated", is_flag=True, help="Download the animated 360-degree turntable GIF instead of a static JPEG.")
@click.pass_obj
def model_thumb(session, model_id, output, animated):
    """Save a 3D model's cached thumbnail or animated turntable GIF."""
    backend = session.backend()
    if session.dry_run:
        session.emit({"dryRun": True, "modelId": model_id, "output": str(output), "animated": animated})
    else:
        session.emit(export_model_thumb(backend, model_id, output, animated=animated))


@model.command("render")
@click.argument("model_file", type=click.Path(exists=True, dir_okay=False, resolve_path=True))
@click.option("-o", "--out", "output_path", type=click.Path(dir_okay=False, resolve_path=True), help="Output image or turntable GIF path.")
@click.option("--out-dir", type=click.Path(file_okay=False, resolve_path=True), help="Output directory when rendering multiple views.")
@click.option("--views", help="Comma-separated camera views: iso,front,back,left,right,top,bottom,iso-back.")
@click.option("--sheet", is_flag=True, help="Composite multiple views into a contact sheet image.")
@click.option("--layout", type=click.Choice(["grid", "row"]), help="Contact sheet layout: grid (default) or row.")
@click.option("--columns", type=click.IntRange(min=1), help="Contact sheet column count override.")
@click.option("--labels/--no-labels", default=True, help="Show view name badges on contact sheet tiles.")
@click.option("--size", type=click.IntRange(128, 4096), help="Square output size in pixels (default 1024).")
@click.option("--width", type=click.IntRange(128, 4096), help="Output width in pixels.")
@click.option("--height", type=click.IntRange(128, 4096), help="Output height in pixels.")
@click.option("--azimuth", type=float, help="Custom horizontal camera angle in degrees.")
@click.option("--elevation", type=float, help="Custom vertical camera angle in degrees (-89 to 89).")
@click.option("--focus", help="Comma-separated mesh/node names or substrings to frame tightly.")
@click.option("--y-range", help="Normalized vertical slice min,max (0..1, e.g. 0.45,0.65).")
@click.option("--target", help="Explicit camera look-at target x,y,z in model space.")
@click.option("--zoom", type=float, help="Camera zoom multiplier (e.g. 2.0 = 2x closer).")
@click.option("--only", help="Only render meshes/objects matching these comma-separated names or substrings.")
@click.option("--hide", help="Hide meshes/objects matching these comma-separated names or substrings.")
@click.option("--frame", type=float, help="Blender .blend timeline frame to evaluate before exporting.")
@click.option("--view-layer", help="Blender .blend view layer name to export visible objects from.")
@click.option("--format", "fmt", type=click.Choice(["png", "jpeg"]), help="Image format (default png).")
@click.option("--wireframe", is_flag=True, help="Draw wireframe mesh overlay.")
@click.option("--rig", is_flag=True, help="Show X-ray armature/bone overlay.")
@click.option("--grid", is_flag=True, help="Show studio floor grid.")
@click.option("--bg", "background", help="Background hex color (e.g. #ffffff) or 'transparent' (PNG only).")
@click.option("--animation", help="Animation or pose clip name or 0-based index.")
@click.option("--animation-time", type=float, help="Seek animation clip to timestamp in seconds.")
@click.option("--turntable", is_flag=True, help="Render a looping 360-degree turntable GIF instead of still shots.")
@click.option("--frames", type=click.IntRange(8, 72), help="Turntable frame count (8-72, default 30).")
@click.pass_obj
def model_render(
    session, model_file, output_path, out_dir, views, sheet, layout, columns, labels, size, width, height,
    azimuth, elevation, focus, y_range, target, zoom, only, hide, frame, view_layer,
    fmt, wireframe, rig, grid, background, animation, animation_time, turntable, frames,
):
    """Photograph any local 3D model file directly (no Rubicon server required)."""
    if session.dry_run:
        session.emit({
            "dryRun": True, "file": model_file, "out": output_path, "outDir": out_dir,
            "views": views, "sheet": sheet, "layout": layout, "turntable": turntable,
        })
        return
    session.emit(render_local_model(
        model_file,
        output_path=output_path,
        output_dir=out_dir,
        views=views,
        sheet=sheet,
        layout=layout,
        columns=columns,
        labels=labels,
        size=size,
        width=width,
        height=height,
        azimuth=azimuth,
        elevation=elevation,
        focus=focus,
        y_range=y_range,
        target=target,
        zoom=zoom,
        only=only,
        hide=hide,
        frame=frame,
        view_layer=view_layer,
        fmt=fmt,
        wireframe=wireframe,
        rig=rig,
        grid=grid,
        background=background,
        animation=animation,
        animation_time=animation_time,
        turntable=turntable,
        frames=frames,
    ))


@model.command("inspect")
@click.argument("model_file", type=click.Path(exists=True, dir_okay=False, resolve_path=True))
@click.option("--frame", type=float, help="Blender .blend timeline frame to evaluate before inspecting.")
@click.option("--view-layer", help="Blender .blend view layer name to inspect.")
@click.pass_obj
def model_inspect(session, model_file, frame, view_layer):
    """Inspect a local 3D model's bounds, meshes, triangles, rig, and animations (no server required)."""
    session.emit(inspect_local_model(model_file, frame=frame, view_layer=view_layer))


# ---- Playback sessions -----------------------------------------------------------------

@cli.group()
def play():
    """Start, inspect and stop playback sessions."""


@play.command("start")
@click.argument("item_id", type=ID)
@click.option("--transport", type=click.Choice(["hls-native", "hls-mse", "progressive"]), help="Preferred converted transport.")
@click.option("--format", "fmt", type=click.Choice(["hls", "mp4", "webm"]), help="Preferred conversion format.")
@click.option("--video-codecs", help="Comma-separated client video codecs.")
@click.option("--audio-codecs", help="Comma-separated client audio codecs.")
@click.option("--containers", help="Comma-separated client containers.")
@click.option("--audio", type=click.IntRange(min=0), help="Audio stream index.")
@click.option("--burn", help="Bitmap subtitle track key to burn in.")
@click.option("--max-height", type=click.IntRange(144, 4320), help="Maximum output height in pixels.")
@click.option("--start", type=float, help="Start position in seconds.")
@click.option("--force-transcode", is_flag=True, help="Force transcoding instead of direct play.")
@click.option("--upscale/--no-upscale", default=None, help="Override GPU upscaling for this session.")
@click.option("--upscale-preset", type=click.Choice(["balanced", "sharp", "cinematic", "anime"]), help="GPU upscale preset.")
@click.option("--upscale-target", type=click.Choice(["1080", "1440", "2160"]), help="GPU upscale target height.")
@click.pass_obj
def play_start(session, item_id, transport, fmt, video_codecs, audio_codecs, containers,
               audio, burn, max_height, start, force_transcode, upscale, upscale_preset, upscale_target):
    """Start a playback session for a movie or episode."""
    if start is not None and (not math.isfinite(start) or start < 0):
        raise click.BadParameter("Enter a finite non-negative start time.", param_hint="--start")
    body: dict = {}
    if transport is not None:
        body["transport"] = transport
    if fmt is not None:
        body["format"] = fmt
    if video_codecs is not None:
        body["vc"] = _split_csv(video_codecs)
    if audio_codecs is not None:
        body["ac"] = _split_csv(audio_codecs)
    if containers is not None:
        body["containers"] = _split_csv(containers)
    if audio is not None:
        body["audio"] = audio
    if burn is not None:
        body["burn"] = burn
    if max_height is not None:
        body["maxHeight"] = max_height
    if start is not None:
        body["start"] = start
    if force_transcode:
        body["forceTranscode"] = True
    if upscale is not None:
        body["upscale"] = upscale
    if upscale_preset is not None:
        body["upscalePreset"] = upscale_preset
    if upscale_target is not None:
        body["upscaleTarget"] = int(upscale_target)
    session.call(f"/api/items/{item_id}/play", "POST", body)


@play.command("status")
@click.argument("sid")
@click.pass_obj
def play_status(session, sid):
    """Check status of an active playback session."""
    session.call(f"/api/play/{sid}/status")


@play.command("stop")
@click.argument("sid")
@click.pass_obj
def play_stop(session, sid):
    """Stop an active playback session."""
    session.call(f"/api/play/{sid}", "DELETE")


# ---- Activity, Settings, Upscale, Translate, Devices -----------------------------------

@cli.group()
def activity():
    """Inspect and control server background activity."""


@activity.command("status")
@click.pass_obj
def activity_status(session):
    """Read active streams, scans, captions and translation jobs."""
    session.call("/api/activity")


@activity.command("pause")
@click.pass_obj
def activity_pause(session):
    """Pause background scans, captions and title translation."""
    session.call("/api/activity", "POST", {"action": "pause"})


@activity.command("resume")
@click.pass_obj
def activity_resume(session):
    """Resume paused background work."""
    session.call("/api/activity", "POST", {"action": "resume"})


@activity.command("retry")
@click.pass_obj
def activity_retry(session):
    """Re-queue scans, captions and title translation."""
    session.call("/api/activity", "POST", {"action": "retry"})


@cli.group()
def settings():
    """Inspect and update server settings."""


@settings.command("get")
@click.pass_obj
def settings_get(session):
    """Read server settings and runtime diagnostics."""
    session.call("/api/settings")


@settings.command("set")
@click.argument("key")
@click.argument("value")
@click.pass_obj
def settings_set(session, key, value):
    """Update a single server setting (booleans, numbers, JSON or strings)."""
    if not key.strip():
        raise click.BadParameter("Setting key cannot be empty.", param_hint="key")
    session.call("/api/settings", "PUT", {key.strip(): _parse_setting_value(value)})


@cli.group()
def upscale():
    """Inspect GPU upscaling status."""


@upscale.command("status")
@click.pass_obj
def upscale_status(session):
    """Check GPU upscaling availability, preset, target and shaders."""
    session.call("/api/upscale")


@cli.group()
def translate():
    """Inspect and trigger local title translation."""


@translate.command("status")
@click.pass_obj
def translate_status(session):
    """Check local title translation progress."""
    session.call("/api/translate")


@translate.command("start")
@click.pass_obj
def translate_start(session):
    """Queue a local title translation pass."""
    session.call("/api/translate", "POST")


@translate.command("models")
@click.option("--url", help="Optional local llama-server URL to query.")
@click.pass_obj
def translate_models(session, url):
    """List local models available for title translation."""
    session.call(_with_query("/api/translate/models", {"url": url}))


@cli.group()
def devices():
    """List or unpair paired devices."""


@devices.command("list")
@click.pass_obj
def devices_list(session):
    """List paired devices."""
    session.call("/api/devices")


@devices.command("remove")
@click.argument("device_id", type=ID)
@click.pass_obj
def devices_remove(session, device_id):
    """Unpair a device and stop its active streams."""
    session.call(f"/api/devices/{device_id}", "DELETE")


# ---- Locks (read-only status & locking only; agents may NEVER unlock) ------------------

@cli.group()
def lock():
    """Inspect lock status or re-lock folders. Agents and CLI models cannot unlock PIN-locked folders."""


@lock.command("status")
@click.pass_obj
def lock_status(session):
    """Read lock status (locked folders remain hidden to CLI/agent clients)."""
    session.call("/api/lock")


@lock.command("lock")
@click.argument("folder_id", required=False, type=ID)
@click.option("--library", "library_id", type=ID, help="Lock an entire library by ID.")
@click.pass_obj
def lock_again(session, folder_id, library_id):
    """Hide one unlocked folder, a library, or all unlocked folders."""
    if folder_id is not None and library_id is not None:
        raise click.UsageError("Pass either FOLDER_ID or --library, not both.")
    if folder_id is not None:
        body = {"id": folder_id}
    elif library_id is not None:
        body = {"library": library_id}
    else:
        body = {}
    session.call("/api/lock/lock", "POST", body)


# ---- REPL ------------------------------------------------------------------------------

@cli.command()
@click.option("--fail-fast", is_flag=True, help="Stop on the first error in non-interactive mode.")
@click.pass_context
def repl(ctx, fail_fast):
    """Run commands interactively with the current global options."""
    session = ctx.obj
    if session.in_repl:
        raise click.UsageError("Already in the Rubicon REPL.")
    skin = ReplSkin(version="0.1.0")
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
    if session.timeout != 30.0:
        options.extend(["--timeout", str(session.timeout)])
    if session.json_output:
        options.append("--json")
    if session.dry_run:
        options.append("--dry-run")

    failed = False
    while True:
        try:
            line = skin.get_input(prompt) if interactive else input()
            if not line.strip():
                continue
            if line.strip() in {"exit", "quit"}:
                break
            if line.strip() == "help" and interactive:
                skin.help({name: cmd.short_help or cmd.help or "" for name, cmd in cli.commands.items()})
                continue
            rv = cli.main([*options, *split_command(line)], standalone_mode=False, obj=session)
            if isinstance(rv, int) and rv != 0:
                failed = True
                if fail_fast and not interactive:
                    break
        except (EOFError, KeyboardInterrupt):
            break
        except click.exceptions.Exit as exc:
            if exc.exit_code != 0:
                failed = True
                if fail_fast and not interactive:
                    break
        except (BackendError, click.ClickException, ValueError) as exc:
            failed = True
            session.error(exc)
            if fail_fast and not interactive:
                break
    if interactive:
        skin.print_goodbye()
    if not interactive and failed:
        ctx.exit(1)


def main():
    cli(prog_name="cli-anything-rubicon")


if __name__ == "__main__":
    main()
