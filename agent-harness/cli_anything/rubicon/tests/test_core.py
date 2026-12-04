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
        RubiconBackend(port, ".")


def test_port_required():
    result = CliRunner().invoke(cli, ["--json", "status"])
    assert result.exit_code == 1
    assert "--port" in json.loads(result.stderr)["error"]


def test_dry_run_has_no_request(monkeypatch):
    def fail(*args):
        pytest.fail("Dry run contacted the backend")

    monkeypatch.setattr(RubiconBackend, "request", fail)
    result = CliRunner().invoke(cli, ["--port", "18000", "--fixture-dir", ".", "--json", "--dry-run",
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
            assert (method, path, body) == ("GET", "/api/settings", None)
            assert headers["X-Requested-With"] == "cli-anything-rubicon"

        def getresponse(self):
            return response

        def close(self):
            pass

    monkeypatch.setattr(rubicon_backend, "HTTPConnection", Connection)
    with pytest.raises(BackendError, match=error):
        RubiconBackend(18000, ".").json("GET", "/api/me")


def test_partial_export_cleans_up(tmp_path, monkeypatch):
    @contextmanager
    def request(self, method, path):
        assert (method, path) == ("GET", "/api/items/7/direct")
        yield Response(b"short")

    monkeypatch.setattr(RubiconBackend, "request", request)
    with pytest.raises(BackendError, match="complete"):
        export_original(RubiconBackend(18000, tmp_path), 7, tmp_path / "fixture.mp4")
    assert list(tmp_path.iterdir()) == []


def test_repl_dispatches_commands_and_retains_options():
    result = CliRunner().invoke(
        cli, ["--port", "18000", "--fixture-dir", ".", "--json", "--dry-run"],
        input="item watched 1 yes\nitem watched 2 no\nexit\n",
    )
    assert result.exit_code == 0
    assert [json.loads(line)["body"] for line in result.stdout.splitlines()] == [
        {"watched": True}, {"watched": False},
    ]


def fake_server(monkeypatch, data_dir):
    """Serve /api/settings for a server using data_dir and record every request path."""
    paths = []

    class Connection:
        def __init__(self, host, port, timeout):
            pass

        def request(self, method, path, *, body, headers):
            paths.append(path)

        def getresponse(self):
            if paths[-1] == "/api/settings":
                return Response(json.dumps({"dataDir": str(data_dir)}).encode())
            return Response(b"[]")

        def close(self):
            pass

    monkeypatch.setattr(rubicon_backend, "HTTPConnection", Connection)
    return paths


def test_refuses_server_with_other_data_dir(tmp_path, monkeypatch):
    (tmp_path / "fixture").mkdir()
    (tmp_path / "live").mkdir()
    paths = fake_server(monkeypatch, tmp_path / "live")
    with pytest.raises(BackendError, match="fixture"):
        RubiconBackend(18000, tmp_path / "fixture").json("GET", "/api/libraries")
    assert paths == ["/api/settings"]


def test_accepts_server_with_fixture_data_dir(tmp_path, monkeypatch):
    paths = fake_server(monkeypatch, tmp_path)
    backend = RubiconBackend(18000, tmp_path)
    assert backend.json("GET", "/api/libraries") == []
    assert backend.json("GET", "/api/libraries") == []
    assert paths == ["/api/settings", "/api/libraries", "/api/libraries"]


def test_fixture_dir_required():
    result = CliRunner().invoke(cli, ["--port", "18000", "--json", "status"])
    assert result.exit_code == 1
    assert "--fixture-dir" in json.loads(result.stderr)["error"]


def test_windows_repl_keeps_backslashes():
    from cli_anything.rubicon.rubicon_cli import split_command
    line = r'library add "My Films" movies C:\fixture\movies "D:\Scratch Films"'
    assert split_command(line, windows=True) == [
        "library", "add", "My Films", "movies", r"C:\fixture\movies", r"D:\Scratch Films",
    ]
    assert split_command(r"search Harness\ Film", windows=False) == ["search", "Harness Film"]


def test_export_write_failure_names_destination_and_reason(tmp_path, monkeypatch):
    import errno
    import tempfile

    real = tempfile.NamedTemporaryFile

    class FullDisk:
        def __init__(self, **kwargs):
            self.file = real(**kwargs)
            self.name = self.file.name

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.file.close()

        def write(self, data):
            raise OSError(errno.ENOSPC, "No space left on device")

    fake_server(monkeypatch, tmp_path)
    monkeypatch.setattr(tempfile, "NamedTemporaryFile", FullDisk)
    with pytest.raises(BackendError) as caught:
        export_original(RubiconBackend(18000, tmp_path), 7, tmp_path / "fixture.mp4")
    message = str(caught.value)
    assert str(tmp_path / "fixture.mp4") in message
    assert "No space left on device" in message
    assert "fixture server" not in message
    assert not [p for p in tmp_path.iterdir() if p.is_file()]
