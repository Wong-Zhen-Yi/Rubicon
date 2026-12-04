"""Save a direct stream from Rubicon."""

import contextlib
import os
import tempfile
from http.client import HTTPException

from cli_anything.rubicon.utils.rubicon_backend import TRANSFER_FAILED, BackendError


def export_original(backend, item_id, destination):
    if os.path.lexists(destination):
        raise BackendError("The output already exists.")
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as output:
            temp_path = output.name
            with backend.request("GET", f"/api/items/{item_id}/direct") as response:
                expected = response.getheader("Content-Length")
                size = 0
                while chunk := _read(response):
                    output.write(chunk)
                    size += len(chunk)
                if expected is None or not expected.isdecimal() or size != int(expected):
                    raise BackendError("Rubicon did not deliver a complete original stream.")
        # Publish the complete file without replacing another writer's output.
        try:
            os.link(temp_path, destination)
        except OSError as exc:
            raise BackendError(f"Could not publish the output: {_reason(exc)}. "
                               "Use a new path on a filesystem that supports hard links.") from exc
    except OSError as exc:
        raise BackendError(f"Could not write {destination}: {_reason(exc)}.") from exc
    finally:
        if temp_path is not None:
            # A failed cleanup must not hide the error that led here.
            with contextlib.suppress(OSError):
                os.unlink(temp_path)
    return {"output": str(destination), "bytes": size}


def _read(response):
    """Read the next chunk, reporting network failures apart from local write failures."""
    try:
        return response.read(1024 * 1024)
    except (OSError, HTTPException) as exc:
        raise BackendError(TRANSFER_FAILED) from exc


def _reason(exc):
    return exc.strerror or type(exc).__name__
