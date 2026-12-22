"""Talk to an isolated Rubicon HTTP server over IPv4 loopback."""

from contextlib import contextmanager
from http.client import HTTPConnection, HTTPException
import json
import math
import os
from pathlib import Path


TRANSFER_FAILED = "Rubicon connection or transfer failed. Check the local fixture server and port."
AGENT_ID = "cli-anything-rubicon"


class BackendError(Exception):
    """An API, transport or output failure safe to print."""

    def __init__(self, message: str, *, status: int | None = None, code: str | None = None):
        super().__init__(message)
        self.status = status
        self.code = code

    def to_dict(self) -> dict:
        payload: dict = {"error": str(self)}
        if self.status is not None:
            payload["status"] = self.status
        if self.code is not None:
            payload["code"] = self.code
        return payload


class RubiconBackend:
    """Loopback HTTP client for a verified synthetic Rubicon fixture server.

    Every request identifies itself as an AI/CLI agent so the server always denies
    PIN-locked folder unlock/reset operations and hides locked folders.
    """

    def __init__(self, port: int, fixture_dir, timeout: float = 30.0):
        if not 1 <= port <= 65535 or port == 8420:
            raise ValueError("Choose a loopback test port other than 8420.")
        if not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("Timeout must be a positive finite number.")
        self.port = port
        self.fixture_dir = Path(fixture_dir)
        self.timeout = float(timeout)
        self._verified = False

    @contextmanager
    def request(self, method: str, path: str, body=None):
        self._verify_fixture()
        with self._send(method, path, body) as response:
            yield response

    def json(self, method: str, path: str, body=None):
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
            raise BackendError(
                "The server on this port does not use the --fixture-dir data directory. "
                "Start a fixture server with RUBICON_DATA_DIR set to that directory.",
                code="FIXTURE_MISMATCH",
            )
        self._verified = True

    @contextmanager
    def _send(self, method: str, path: str, body=None):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=self.timeout)
        headers = {
            "X-Rubicon-Agent": AGENT_ID,
            "X-Requested-With": AGENT_ID,
        }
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
                if response.status != 200:
                    raise _error_from_response(response)
                yield response
        finally:
            connection.close()


def _error_from_response(response) -> BackendError:
    message = f"Rubicon returned HTTP {response.status}."
    code = None
    try:
        raw = response.read()
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            if isinstance(parsed.get("error"), str) and parsed["error"].strip():
                message = parsed["error"].strip()
            if isinstance(parsed.get("code"), str) and parsed["code"].strip():
                code = parsed["code"].strip()
    except (OSError, HTTPException, ValueError, UnicodeError):
        pass
    return BackendError(message, status=response.status, code=code)


def _parse(response):
    try:
        body = response.read()
    except (OSError, HTTPException) as exc:
        raise BackendError(TRANSFER_FAILED) from exc
    try:
        return json.loads(body)
    except (ValueError, UnicodeError) as exc:
        raise BackendError("Rubicon returned an invalid JSON response.") from exc
