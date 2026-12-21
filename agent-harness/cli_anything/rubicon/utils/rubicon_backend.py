"""Talk to a Rubicon HTTP server over IPv4 loopback."""

import json
import os
from contextlib import contextmanager
from http.client import HTTPConnection, HTTPException
from pathlib import Path


TRANSFER_FAILED = "Rubicon connection or transfer failed. Check the local fixture server and port."


class BackendError(Exception):
    """An API, transport or output failure safe to print."""


UNLOCK_COOKIE = "rubicon_unlock="


class RubiconBackend:
    def __init__(self, port: int, fixture_dir, session=None):
        if not 1 <= port <= 65535 or port == 8420:
            raise ValueError("Choose a loopback test port other than 8420.")
        self.port = port
        self.fixture_dir = Path(fixture_dir)
        self._verified = False
        # Holds `unlock`, the token that shows locked folders after `lock unlock`.
        self._session = session

    @contextmanager
    def request(self, method, path, body=None):
        self._verify_fixture()
        with self._send(method, path, body) as response:
            yield response

    def json(self, method, path, body=None):
        with self.request(method, path, body) as response:
            return _parse(response)

    def _verify_fixture(self):
        """Refuse to talk to a server unless it keeps its data in the fixture directory."""
        if self._verified:
            return
        with self._send("GET", "/api/settings") as response:
            settings = _parse(response)
        data_dir = settings.get("dataDir") if isinstance(settings, dict) else None
        try:
            same = isinstance(data_dir, str) and os.path.samefile(data_dir, self.fixture_dir)
        except OSError:
            same = False
        if not same:
            # Never echo the server's data directory: it may belong to a live library.
            raise BackendError("The server on this port does not use the --fixture-dir data directory. "
                               "Start a fixture server with RUBICON_DATA_DIR set to that directory.")
        self._verified = True

    @contextmanager
    def _send(self, method, path, body=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=30)
        headers = {"X-Requested-With": "cli-anything-rubicon"}
        unlock = getattr(self._session, "unlock", None)
        if unlock:
            headers["X-Rubicon-Unlock"] = unlock
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body, allow_nan=False).encode()
        try:
            try:
                connection.request(method, path, body=payload, headers=headers)
                response = connection.getresponse()
            except (OSError, HTTPException) as exc:
                raise BackendError(TRANSFER_FAILED) from exc
            # Errors raised while the caller reads or saves the body are left for the caller to report.
            with response:
                self._keep_unlock(response)
                if response.status != 200:
                    raise BackendError(f"Rubicon returned HTTP {response.status}.")
                yield response
        finally:
            connection.close()

    def _keep_unlock(self, response):
        """Remember the unlock token the server sets, or forget it when the server clears it."""
        if self._session is None:
            return
        for header in response.headers.get_all("Set-Cookie") or []:
            first = header.split(";", 1)[0].strip()
            if first.startswith(UNLOCK_COOKIE):
                self._session.unlock = first[len(UNLOCK_COOKIE):] or None


def _parse(response):
    try:
        body = response.read()
    except (OSError, HTTPException) as exc:
        raise BackendError(TRANSFER_FAILED) from exc
    try:
        return json.loads(body)
    except (ValueError, UnicodeError) as exc:
        raise BackendError("Rubicon returned an invalid JSON response.") from exc
