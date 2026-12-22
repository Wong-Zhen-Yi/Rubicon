"""Save media, photo, or 3D model bytes atomically from Rubicon."""

import contextlib
from http.client import HTTPException
import os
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


def _read(response):
    """Read the next chunk, reporting network failures apart from local write failures."""
    try:
        return response.read(1024 * 1024)
    except (OSError, HTTPException) as exc:
        raise BackendError(TRANSFER_FAILED) from exc


def _reason(exc):
    return exc.strerror or type(exc).__name__
