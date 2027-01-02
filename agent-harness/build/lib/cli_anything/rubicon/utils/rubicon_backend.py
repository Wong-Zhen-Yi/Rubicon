"""Talk to a Rubicon HTTP server over IPv4 loopback."""

import json
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPException


class BackendError(Exception):
    """An API or transport failure safe to print."""


class RubiconBackend:
    def __init__(self, port: int):
        if not 1 <= port <= 65535 or port == 8420:
            raise ValueError("Choose a loopback test port other than 8420.")
        self.port = port

    @contextmanager
    def request(self, method, path, body=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=30)
        headers = {"X-Requested-With": "cli-anything-rubicon"}
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body, allow_nan=False).encode()
        try:
            connection.request(method, path, body=payload, headers=headers)
            with connection.getresponse() as response:
                if response.status != 200:
                    raise BackendError(f"Rubicon returned HTTP {response.status}.")
                yield response
        except (OSError, HTTPException) as exc:
            raise BackendError("Rubicon connection or transfer failed. Check the local fixture server and port.") from exc
        finally:
            connection.close()

    def json(self, method, path, body=None):
        with self.request(method, path, body) as response:
            try:
                return json.load(response)
            except (ValueError, UnicodeError) as exc:
                raise BackendError("Rubicon returned an invalid JSON response.") from exc
