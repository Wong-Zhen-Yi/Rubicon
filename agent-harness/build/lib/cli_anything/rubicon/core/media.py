"""Save a direct stream from Rubicon."""

import os
import tempfile

from cli_anything.rubicon.utils.rubicon_backend import BackendError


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
                while chunk := response.read(1024 * 1024):
                    output.write(chunk)
                    size += len(chunk)
                if expected is None or not expected.isdecimal() or size != int(expected):
                    raise BackendError("Rubicon did not deliver a complete original stream.")
        # Publish the complete file without replacing another writer's output.
        os.link(temp_path, destination)
    except OSError as exc:
        raise BackendError("Could not save the output. Use a new path on a filesystem that supports hard links.") from exc
    finally:
        if temp_path is not None:
            os.unlink(temp_path)
    return {"output": str(destination), "bytes": size}
