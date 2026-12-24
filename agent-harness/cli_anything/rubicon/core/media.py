"""Save media, photo, or 3D model bytes atomically from Rubicon."""

import contextlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import subprocess
import tempfile

from cli_anything.rubicon.utils.rubicon_backend import TRANSFER_FAILED, BackendError


def download_file(backend, api_path: str, destination, *, incomplete_error: str = "Rubicon did not deliver a complete file."):
    """Download an endpoint to a new local path atomically using a hard link."""
    if os.path.lexists(destination):
        raise BackendError("The output already exists.")
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as output:
            temp_path = output.name
            with backend.request("GET", api_path) as response:
                expected = response.getheader("Content-Length")
                size = 0
                while chunk := _read(response):
                    output.write(chunk)
                    size += len(chunk)
                if expected is None or not expected.isdecimal() or size != int(expected):
                    raise BackendError(incomplete_error)
        # Publish the complete file without replacing another writer's output.
        try:
            os.link(temp_path, destination)
        except OSError as exc:
            raise BackendError(
                f"Could not publish the output: {_reason(exc)}. "
                "Use a new path on a filesystem that supports hard links."
            ) from exc
    except OSError as exc:
        raise BackendError(f"Could not write {destination}: {_reason(exc)}.") from exc
    finally:
        if temp_path is not None:
            # A failed cleanup must not hide the error that led here.
            with contextlib.suppress(OSError):
                os.unlink(temp_path)
    return {"output": str(destination), "bytes": size}


def export_original(backend, item_id: int, destination):
    """Save the original video stream for an item to a new local file."""
    return download_file(
        backend,
        f"/api/items/{item_id}/direct",
        destination,
        incomplete_error="Rubicon did not deliver a complete original stream.",
    )


def export_photo(backend, photo_id: int, destination, *, thumb: str | None = None):
    """Save a full photo (original file) or JPEG thumbnail (size 's' or 'm')."""
    path = f"/api/photos/{photo_id}/thumb?size={thumb}" if thumb else f"/api/photos/{photo_id}/full?download=1"
    return download_file(backend, path, destination)


def download_model(backend, model_id: int, destination):
    """Save the original 3D model file to a new local path."""
    return download_file(backend, f"/api/models/{model_id}/download", destination)


def export_model_thumb(backend, model_id: int, destination, *, animated: bool = False):
    """Save a 3D model's cached static JPEG thumbnail or animated GIF turntable."""
    query = "?animated=1" if animated else ""
    return download_file(backend, f"/api/models/{model_id}/thumb{query}", destination)


def _find_render_script() -> Path:
    env_home = os.environ.get("RUBICON_HOME", "").strip()
    candidates = []
    if env_home:
        candidates.append(Path(env_home) / "src" / "model-render.ts")
    # Walk up from agent-harness/cli_anything/rubicon/core/media.py to repo root.
    candidates.append(Path(__file__).resolve().parents[4] / "src" / "model-render.ts")
    candidates.append(Path.cwd() / "src" / "model-render.ts")
    for path in candidates:
        if path.is_file():
            return path
    raise BackendError("Could not locate Rubicon's src/model-render.ts. Set RUBICON_HOME to the Rubicon checkout.")


def _run_model_render(args: list[str], *, timeout: float = 180.0):
    script = _find_render_script()
    cmd = ["node", str(script), *args, "--json"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise BackendError("Node.js (node) is required on PATH to render 3D models.") from exc
    except subprocess.TimeoutExpired as exc:
        raise BackendError("3D model render timed out.") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip() or f"Render exited with status {proc.returncode}."
        raise BackendError(detail)
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise BackendError(f"Unexpected output from Rubicon 3D renderer: {proc.stdout.strip()[:200]}") from exc


def render_local_model(
    model_file,
    *,
    output_path=None,
    output_dir=None,
    views: str | None = None,
    sheet: bool = False,
    layout: str | None = None,
    columns: int | None = None,
    labels: bool = True,
    size: int | None = None,
    width: int | None = None,
    height: int | None = None,
    azimuth: float | None = None,
    elevation: float | None = None,
    focus: str | None = None,
    y_range: str | None = None,
    target: str | None = None,
    zoom: float | None = None,
    only: str | None = None,
    hide: str | None = None,
    frame: float | None = None,
    view_layer: str | None = None,
    fmt: str | None = None,
    wireframe: bool = False,
    rig: bool = False,
    grid: bool = False,
    background: str | None = None,
    animation: str | None = None,
    animation_time: float | None = None,
    turntable: bool = False,
    frames: int | None = None,
):
    """Render studio-lit pictures or a 360-degree turntable GIF of a local 3D model file."""
    args = [str(model_file)]
    if output_path is not None:
        args += ["--out", str(output_path)]
    if output_dir is not None:
        args += ["--out-dir", str(output_dir)]
    if views:
        args += ["--views", views]
    if sheet:
        args.append("--sheet")
    if layout:
        args += ["--layout", layout]
    if columns is not None:
        args += ["--columns", str(columns)]
    if not labels:
        args.append("--no-labels")
    if size is not None:
        args += ["--size", str(size)]
    if width is not None:
        args += ["--width", str(width)]
    if height is not None:
        args += ["--height", str(height)]
    if azimuth is not None:
        args += ["--azimuth", str(azimuth)]
    if elevation is not None:
        args += ["--elevation", str(elevation)]
    if focus:
        args += ["--focus", focus]
    if y_range:
        args += ["--y-range", y_range]
    if target:
        args += ["--target", target]
    if zoom is not None:
        args += ["--zoom", str(zoom)]
    if only:
        args += ["--only", only]
    if hide:
        args += ["--hide", hide]
    if frame is not None:
        args += ["--frame", str(frame)]
    if view_layer:
        args += ["--view-layer", view_layer]
    if fmt:
        args += ["--format", fmt]
    if wireframe:
        args.append("--wireframe")
    if rig:
        args.append("--rig")
    if grid:
        args.append("--grid")
    if background:
        args += ["--bg", background]
    if animation is not None:
        args += ["--animation", str(animation)]
    if animation_time is not None:
        args += ["--animation-time", str(animation_time)]
    if turntable:
        args.append("--turntable")
    if frames is not None:
        args += ["--frames", str(frames)]
    return _run_model_render(args)


def inspect_local_model(model_file, *, frame: float | None = None, view_layer: str | None = None):
    """Inspect geometry, bounding box, mesh/group names, rig, and animations of a local 3D model file."""
    args = [str(model_file), "--inspect"]
    if frame is not None:
        args += ["--frame", str(frame)]
    if view_layer:
        args += ["--view-layer", view_layer]
    return _run_model_render(args)


def _read(response):
    """Read the next chunk, reporting network failures apart from local write failures."""
    try:
        return response.read(1024 * 1024)
    except (OSError, HTTPException) as exc:
        raise BackendError(TRANSFER_FAILED) from exc


def _reason(exc):
    return exc.strerror or type(exc).__name__
