from contextlib import contextmanager
import inspect
from io import BytesIO
import json

from click.testing import CliRunner as _BaseCliRunner
import pytest

from cli_anything.rubicon.core.media import download_model, export_original, export_photo
from cli_anything.rubicon.rubicon_cli import cli, split_command
from cli_anything.rubicon.utils import rubicon_backend
from cli_anything.rubicon.utils.repl_skin import format_result
from cli_anything.rubicon.utils.rubicon_backend import AGENT_ID, BackendError, RubiconBackend


def CliRunner():
    """Keep stdout and stderr separate on both Click 8.1 and Click 8.2+."""
    if "mix_stderr" in inspect.signature(_BaseCliRunner.__init__).parameters:
        return _BaseCliRunner(mix_stderr=False)
    return _BaseCliRunner()


@pytest.mark.parametrize("port", [0, 8420, 65536])
def test_reject_port(port):
    with pytest.raises(ValueError):
        RubiconBackend(port, ".")


@pytest.mark.parametrize("timeout", [0, -5, float("nan"), float("inf")])
def test_reject_timeout(timeout):
    with pytest.raises(ValueError):
        RubiconBackend(18000, ".", timeout=timeout)


def test_port_required():
    result = CliRunner().invoke(cli, ["--json", "status"])
    assert result.exit_code == 1
    assert "--port" in json.loads(result.stderr)["error"]


def test_fixture_dir_required():
    result = CliRunner().invoke(cli, ["--port", "18000", "--json", "status"])
    assert result.exit_code == 1
    assert "--fixture-dir" in json.loads(result.stderr)["error"]


def test_lock_unlock_command_removed():
    result = CliRunner().invoke(cli, ["--port", "18000", "--fixture-dir", ".", "--json", "lock", "unlock"])
    assert result.exit_code == 2
    err = json.loads(result.stderr)
    assert err["code"] == "USAGE_ERROR"
    assert "unlock" in err["error"].lower()


def test_usage_error_emits_json_in_json_mode():
    result = CliRunner().invoke(cli, ["--port", "18000", "--fixture-dir", ".", "--json", "item", "progress", "1", "nan"])
    assert result.exit_code == 2
    err = json.loads(result.stderr)
    assert err["code"] == "USAGE_ERROR"
    assert "finite" in err["error"].lower()


def test_dry_run_has_no_request(monkeypatch):
    def fail(*args):
        pytest.fail("Dry run contacted the backend")

    monkeypatch.setattr(RubiconBackend, "request", fail)
    result = CliRunner().invoke(
        cli,
        ["--port", "18000", "--fixture-dir", ".", "--json", "--dry-run", "item", "watched", "5", "no"],
    )
    assert result.exit_code == 0
    assert json.loads(result.stdout) == {
        "dryRun": True,
        "method": "POST",
        "path": "/api/items/5/watched",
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
            assert (host, port, timeout) == ("127.0.0.1", 18000, 30.0)

        def request(self, method, path, *, body, headers):
            assert (method, path, body) == ("GET", "/api/settings", None)
            assert headers["X-Requested-With"] == AGENT_ID
            assert headers["X-Rubicon-Agent"] == AGENT_ID
            assert "X-Rubicon-Unlock" not in headers

        def getresponse(self):
            return response

        def close(self):
            pass

    monkeypatch.setattr(rubicon_backend, "HTTPConnection", Connection)
    with pytest.raises(BackendError, match=error):
        RubiconBackend(18000, ".").json("GET", "/api/me")


def test_backend_parses_structured_json_errors(tmp_path, monkeypatch):
    def responder(method, path, body, headers):
        if path == "/api/settings":
            return 200, json.dumps({"dataDir": str(tmp_path)}).encode()
        return 403, json.dumps({"error": "Agents cannot unlock folders.", "code": "AGENT_FORBIDDEN"}).encode()

    fake_server(monkeypatch, tmp_path, responder=responder)
    result = CliRunner().invoke(
        cli, ["--port", "18000", "--fixture-dir", str(tmp_path), "--json", "status"]
    )
    assert result.exit_code == 1
    assert json.loads(result.stderr) == {
        "error": "Agents cannot unlock folders.",
        "status": 403,
        "code": "AGENT_FORBIDDEN",
    }


def test_partial_export_cleans_up(tmp_path, monkeypatch):
    @contextmanager
    def request(self, method, path):
        assert (method, path) == ("GET", "/api/items/7/direct")
        yield Response(b"short")

    monkeypatch.setattr(RubiconBackend, "request", request)
    with pytest.raises(BackendError, match="complete"):
        export_original(RubiconBackend(18000, tmp_path), 7, tmp_path / "fixture.mp4")
    assert list(tmp_path.iterdir()) == []


def fake_server(monkeypatch, data_dir, responder=None):
    """Serve /api/settings for a server using data_dir and record every request."""
    requests = []

    class Connection:
        def __init__(self, host, port, timeout):
            self.timeout = timeout

        def request(self, method, path, *, body, headers):
            assert headers["X-Rubicon-Agent"] == AGENT_ID
            assert headers["X-Requested-With"] == AGENT_ID
            assert "X-Rubicon-Unlock" not in headers
            parsed_body = json.loads(body) if body is not None else None
            requests.append({
                "method": method,
                "path": path,
                "body": parsed_body,
                "headers": headers,
                "timeout": self.timeout,
            })

        def getresponse(self):
            last = requests[-1]
            if responder is not None:
                status, raw = responder(last["method"], last["path"], last["body"], last["headers"])
                resp = Response(raw)
                resp.status = status
                return resp
            if last["path"] == "/api/settings":
                return Response(json.dumps({"dataDir": str(data_dir)}).encode())
            return Response(b"{}")

        def close(self):
            pass

    monkeypatch.setattr(rubicon_backend, "HTTPConnection", Connection)
    return requests


def test_refuses_server_with_other_data_dir_without_leaking_path(tmp_path, monkeypatch):
    (tmp_path / "fixture").mkdir()
    secret_live = tmp_path / "live-secret-dir"
    secret_live.mkdir()
    requests = fake_server(monkeypatch, secret_live)
    with pytest.raises(BackendError) as caught:
        RubiconBackend(18000, tmp_path / "fixture").json("GET", "/api/libraries")
    assert caught.value.code == "FIXTURE_MISMATCH"
    assert "live-secret-dir" not in str(caught.value)
    assert [r["path"] for r in requests] == ["/api/settings"]


def test_accepts_server_with_fixture_data_dir(tmp_path, monkeypatch):
    requests = fake_server(monkeypatch, tmp_path)
    backend = RubiconBackend(18000, tmp_path)
    assert backend.json("GET", "/api/libraries") == {}
    assert backend.json("GET", "/api/libraries") == {}
    assert [r["path"] for r in requests] == ["/api/settings", "/api/libraries", "/api/libraries"]


def test_repl_caches_verified_backend_and_exits_nonzero_on_failure(tmp_path, monkeypatch):
    def responder(method, path, body, headers):
        if path == "/api/settings":
            return 200, json.dumps({"dataDir": str(tmp_path)}).encode()
        if path == "/api/items/999":
            return 404, json.dumps({"error": "Not found."}).encode()
        return 200, json.dumps({"ok": True}).encode()

    requests = fake_server(monkeypatch, tmp_path, responder=responder)
    result = CliRunner().invoke(
        cli,
        ["--port", "18000", "--fixture-dir", str(tmp_path), "--json", "repl"],
        input="status\nitem show 999\nhome\nexit\n",
    )
    assert result.exit_code == 1
    assert [r["path"] for r in requests] == ["/api/settings", "/api/me", "/api/items/999", "/api/home"]
    assert len(result.stdout.splitlines()) == 2
    assert json.loads(result.stderr)["status"] == 404


def test_repl_fail_fast_stops_on_first_error(tmp_path, monkeypatch):
    def responder(method, path, body, headers):
        if path == "/api/settings":
            return 200, json.dumps({"dataDir": str(tmp_path)}).encode()
        if path == "/api/items/999":
            return 404, json.dumps({"error": "Missing."}).encode()
        return 200, json.dumps({"ok": True}).encode()

    requests = fake_server(monkeypatch, tmp_path, responder=responder)
    result = CliRunner().invoke(
        cli,
        ["--port", "18000", "--fixture-dir", str(tmp_path), "--json", "repl", "--fail-fast"],
        input="item show 999\nhome\n",
    )
    assert result.exit_code == 1
    assert [r["path"] for r in requests] == ["/api/settings", "/api/items/999"]


def test_repl_dispatches_commands_and_retains_options():
    result = CliRunner().invoke(
        cli,
        ["--port", "18000", "--fixture-dir", ".", "--json", "--dry-run"],
        input="item watched 1 yes\nitem watched 2 no\nexit\n",
    )
    assert result.exit_code == 0
    assert [json.loads(line)["body"] for line in result.stdout.splitlines()] == [
        {"watched": True},
        {"watched": False},
    ]


def test_env_var_defaults_and_timeout(tmp_path, monkeypatch):
    requests = fake_server(monkeypatch, tmp_path)
    result = CliRunner().invoke(
        cli,
        ["status"],
        env={
            "RUBICON_CLI_PORT": "18000",
            "RUBICON_FIXTURE_DIR": str(tmp_path),
            "RUBICON_CLI_JSON": "1",
            "RUBICON_CLI_TIMEOUT": "12.5",
        },
    )
    assert result.exit_code == 0
    assert requests[-1]["path"] == "/api/me"
    assert requests[-1]["timeout"] == 12.5


def test_item_plan_omits_trailing_question_mark_and_supports_all_flags(tmp_path, monkeypatch):
    requests = fake_server(monkeypatch, tmp_path)
    res1 = CliRunner().invoke(
        cli, ["--port", "18000", "--fixture-dir", str(tmp_path), "--json", "item", "plan", "4"]
    )
    assert res1.exit_code == 0
    assert requests[-1]["path"] == "/api/items/4/plan"

    res2 = CliRunner().invoke(
        cli,
        [
            "--port", "18000", "--fixture-dir", str(tmp_path), "--json",
            "item", "plan", "4",
            "--format", "hls", "--audio", "1", "--burn", "s2",
            "--max-height", "720", "--start", "12.5", "--force-transcode",
        ],
    )
    assert res2.exit_code == 0
    path = requests[-1]["path"]
    assert path.startswith("/api/items/4/plan?")
    assert "format=hls" in path
    assert "audio=1" in path
    assert "burn=s2" in path
    assert "maxHeight=720" in path
    assert "start=12.5" in path
    assert "forceTranscode=1" in path


def test_expanded_commands_dispatch_expected_requests(tmp_path, monkeypatch):
    requests = fake_server(monkeypatch, tmp_path)
    base = ["--port", "18000", "--fixture-dir", str(tmp_path), "--json"]

    cases = [
        (["library", "show", "2", "--sort", "year", "--order", "desc"], "GET", "/api/libraries/2?sort=year&order=desc", None),
        (["library", "add", "AllPics", "photos", "--whole-computer"], "POST", "/api/libraries", {"name": "AllPics", "type": "photos", "paths": [], "wholeComputer": True}),
        (["scan", "start", "2", "--confirm-empty"], "POST", "/api/libraries/2/scan", {"confirmEmpty": True}),
        (["series", "watched", "3", "yes", "--season", "2"], "POST", "/api/series/3/watched", {"watched": True, "season": 2}),
        (["item", "progress", "5", "42.5", "--duration", "120"], "POST", "/api/items/5/progress", {"position": 42.5, "duration": 120.0}),
        (["item", "chapters", "5"], "GET", "/api/items/5/chapters", None),
        (["album", "show", "8", "--offset", "10", "--limit", "50"], "GET", "/api/albums/8?offset=10&limit=50", None),
        (["photo", "list", "2", "--offset", "0", "--limit", "25"], "GET", "/api/libraries/2/photos?offset=0&limit=25", None),
        (["photo", "show", "9", "--in", "all"], "GET", "/api/photos/9?in=all", None),
        (["model", "list", "3", "--limit", "10"], "GET", "/api/libraries/3/models?limit=10", None),
        (["model", "show", "11"], "GET", "/api/models/11", None),
        (
            ["play", "start", "5", "--transport", "hls-mse", "--format", "hls", "--max-height", "1080",
             "--start", "30", "--upscale", "--upscale-preset", "anime", "--upscale-target", "1440"],
            "POST", "/api/items/5/play",
            {"transport": "hls-mse", "format": "hls", "maxHeight": 1080, "start": 30.0,
             "upscale": True, "upscalePreset": "anime", "upscaleTarget": 1440},
        ),
        (["play", "status", "sid123"], "GET", "/api/play/sid123/status", None),
        (["play", "stop", "sid123"], "DELETE", "/api/play/sid123", None),
        (["activity", "status"], "GET", "/api/activity", None),
        (["activity", "pause"], "POST", "/api/activity", {"action": "pause"}),
        (["activity", "resume"], "POST", "/api/activity", {"action": "resume"}),
        (["activity", "retry"], "POST", "/api/activity", {"action": "retry"}),
        (["settings", "get"], "GET", "/api/settings", None),
        (["settings", "set", "upscale", "true"], "PUT", "/api/settings", {"upscale": True}),
        (["settings", "set", "upscaleTarget", "1440"], "PUT", "/api/settings", {"upscaleTarget": 1440}),
        (["upscale", "status"], "GET", "/api/upscale", None),
        (["translate", "status"], "GET", "/api/translate", None),
        (["translate", "start"], "POST", "/api/translate", None),
        (["translate", "models"], "GET", "/api/translate/models", None),
        (["devices", "list"], "GET", "/api/devices", None),
        (["devices", "remove", "4"], "DELETE", "/api/devices/4", None),
        (["lock", "status"], "GET", "/api/lock", None),
        (["lock", "lock", "--library", "7"], "POST", "/api/lock/lock", {"library": 7}),
    ]

    for argv, expected_method, expected_path, expected_body in cases:
        res = CliRunner().invoke(cli, [*base, *argv])
        assert res.exit_code == 0, f"{argv} failed: {res.stderr}"
        req = requests[-1]
        assert (req["method"], req["path"], req["body"]) == (expected_method, expected_path, expected_body)


def test_photo_and_model_exports(tmp_path, monkeypatch):
    @contextmanager
    def request(self, method, path):
        data = b"0123456789"
        yield Response(data)

    monkeypatch.setattr(RubiconBackend, "request", request)
    backend = RubiconBackend(18000, tmp_path)
    out_photo = tmp_path / "thumb.jpg"
    out_model = tmp_path / "cube.obj"
    assert export_photo(backend, 3, out_photo, thumb="s") == {"output": str(out_photo), "bytes": 10}
    assert download_model(backend, 4, out_model) == {"output": str(out_model), "bytes": 10}
    assert out_photo.read_bytes() == b"0123456789"
    assert out_model.read_bytes() == b"0123456789"


def test_human_readable_formatter():
    table = format_result([{"id": 1, "name": "Movies", "count": 3}, {"id": 2, "name": "Photos", "count": 12}])
    assert "Movies" in table and "Photos" in table and "─" in table
    summary = format_result({"enabled": True, "preset": "balanced", "target": 1080})
    assert "enabled" in summary and "yes" in summary and "balanced" in summary


def test_windows_repl_keeps_backslashes():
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
