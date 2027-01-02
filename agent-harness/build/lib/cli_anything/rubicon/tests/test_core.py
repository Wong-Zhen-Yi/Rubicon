from contextlib import contextmanager
from io import BytesIO
import json

from click.testing import CliRunner
import pytest

from cli_anything.rubicon.core.media import export_original
from cli_anything.rubicon.rubicon_cli import cli
from cli_anything.rubicon.utils import rubicon_backend
from cli_anything.rubicon.utils.rubicon_backend import BackendError, RubiconBackend


@pytest.mark.parametrize("port", [0, 8420, 65536])
def test_reject_port(port):
    with pytest.raises(ValueError):
        RubiconBackend(port)


def test_port_required():
    result = CliRunner().invoke(cli, ["--json", "status"])
    assert result.exit_code == 1
    assert "--port" in json.loads(result.stderr)["error"]


def test_dry_run_has_no_request(monkeypatch):
    def fail(*args):
        pytest.fail("Dry run contacted the backend")

    monkeypatch.setattr(RubiconBackend, "request", fail)
    result = CliRunner().invoke(cli, ["--port", "18000", "--json", "--dry-run",
                                      "item", "watched", "5", "no"])
    assert result.exit_code == 0
    assert json.loads(result.stdout) == {
        "dryRun": True, "method": "POST", "path": "/api/items/5/watched",
        "body": {"watched": False},
    }


class Response(BytesIO):
    status = 200

    def getheader(self, name):
        assert name == "Content-Length"
        return "10"


@pytest.mark.parametrize(("status", "error"), [(302, "HTTP 302"), (200, "invalid JSON")])
def test_backend_response_errors(monkeypatch, status, error):
    response = Response(b"invalid")
    response.status = status

    class Connection:
        def __init__(self, host, port, timeout):
            assert (host, port) == ("127.0.0.1", 18000)

        def request(self, method, path, *, body, headers):
            assert (method, path, body) == ("GET", "/api/me", None)
            assert headers["X-Requested-With"] == "cli-anything-rubicon"

        def getresponse(self):
            return response

        def close(self):
            pass

    monkeypatch.setattr(rubicon_backend, "HTTPConnection", Connection)
    with pytest.raises(BackendError, match=error):
        RubiconBackend(18000).json("GET", "/api/me")


def test_partial_export_cleans_up(tmp_path, monkeypatch):
    @contextmanager
    def request(self, method, path):
        assert (method, path) == ("GET", "/api/items/7/direct")
        yield Response(b"short")

    monkeypatch.setattr(RubiconBackend, "request", request)
    with pytest.raises(BackendError, match="complete"):
        export_original(RubiconBackend(18000), 7, tmp_path / "fixture.mp4")
    assert list(tmp_path.iterdir()) == []


def test_repl_dispatches_commands_and_retains_options():
    result = CliRunner().invoke(
        cli, ["--port", "18000", "--json", "--dry-run"],
        input="item watched 1 yes\nitem watched 2 no\nexit\n",
    )
    assert result.exit_code == 0
    assert [json.loads(line)["body"] for line in result.stdout.splitlines()] == [
        {"watched": True}, {"watched": False},
    ]
