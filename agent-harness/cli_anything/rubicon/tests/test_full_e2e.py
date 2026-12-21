"""Exercise the installed CLI using the real Rubicon server and generated media."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from http.client import HTTPConnection

import pytest

ROOT = Path(__file__).resolve().parents[4]


def _resolve_cli(name):
    executable = shutil.which(name)
    if executable:
        print(f"Using installed command {executable}")
        return [executable]
    if os.environ.get("CLI_ANYTHING_FORCE_INSTALLED") == "1":
        raise RuntimeError(f"{name} must be installed and on PATH")
    return [sys.executable, "-m", "cli_anything.rubicon"]


@pytest.fixture
def fixture_server(tmp_path):
    media = tmp_path / "movies"
    media.mkdir()
    movie = media / "Harness Film (2001).mp4"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
        "color=c=blue:s=96x64:r=24:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        str(movie),
    ], check=True, timeout=20)

    # Import the server factory directly. The normal launcher also checks for updates.
    script = """
        import fs from 'node:fs';
        const { startServer } = await import(process.argv[1]);
        const app = await startServer({
          dataDir: process.argv[2], host: '127.0.0.1', port: 0, quiet: true, controlToken: '',
        });
        if (app.port === 8420) {
          await app.close();
          process.exit(1);
        }
        fs.writeFileSync(process.argv[3], String(app.port) + '\\n');
        process.stdin.resume();
        process.stdin.once('end', () => void app.close());
    """
    ready = tmp_path / "port"
    env = {key: value for key, value in os.environ.items() if not key.startswith("RUBICON_")}
    server = subprocess.Popen([
        "node", "--input-type=module", "-e", script, (ROOT / "src/main.ts").as_uri(),
        str(tmp_path / "data"), str(ready),
    ], env=env, stdin=subprocess.PIPE)
    try:
        for _ in range(200):
            if ready.exists():
                port = ready.read_text()
                if port.endswith("\n"):
                    yield int(port), movie
                    return
            assert server.poll() is None, "Rubicon exited before listening"
            time.sleep(0.05)
        pytest.fail("Rubicon did not report a port")
    finally:
        server.stdin.close()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)
            pytest.fail("Rubicon did not stop after closing its stdin")


class TestCLISubprocess:
    CLI_BASE = _resolve_cli("cli-anything-rubicon")

    def test_help(self):
        result = subprocess.run([*self.CLI_BASE, "--help"], check=True, text=True,
                                capture_output=True, timeout=10)
        assert "Operate an isolated local Rubicon server" in result.stdout

    def test_movie_and_series_workflow(self, fixture_server, tmp_path):
        port, movie = fixture_server

        def run(*args, check=True, fixture_dir=tmp_path / "data"):
            return subprocess.run(
                [*self.CLI_BASE, "--port", str(port), "--fixture-dir", str(fixture_dir),
                 "--json", *map(str, args)],
                check=check, capture_output=True, text=True, timeout=20,
            )

        def call(*args):
            return json.loads(run(*args).stdout)

        def wait_for_scan():
            for _ in range(50):
                status = call("scan", "status")
                if not status["running"]:
                    assert status["errors"] == []
                    return
                time.sleep(0.05)
            pytest.fail("Rubicon did not finish scanning")

        refused = run("library", "list", check=False, fixture_dir=movie.parent)
        assert refused.returncode == 1
        assert "--fixture-dir" in json.loads(refused.stderr)["error"]
        me = call("status")
        assert (me["local"], me["device"]) == (True, None)
        assert call("--dry-run", "library", "add", "Fixture", "movies", movie.parent)["dryRun"]
        assert call("library", "list") == []
        library = call("library", "add", "Fixture", "movies", movie.parent)["id"]
        wait_for_scan()
        call("library", "update", library, "Renamed Fixture", movie.parent)
        wait_for_scan()
        assert call("scan", "start", library)["startedAt"]
        wait_for_scan()
        assert call("library", "list")[0]["name"] == "Renamed Fixture"
        items = call("library", "show", library)["items"]
        assert len(items) == 1
        assert call("search", "Harness Film")["movies"] == items
        assert call("search", "% & ?")["movies"] == []
        item = items[0]["id"]
        assert call("item", "show", item)["title"] == "Harness Film"
        assert call("item", "plan", item, "--video-codecs", "h264",
                    "--containers", "mp4")["mode"] == "direct"
        assert call("item", "progress", item, "0.5")["position"] == 0.5
        assert call("item", "show", item)["position"] == 0.5
        assert call("item", "watched", item, "yes") == {"watched": True}
        assert call("item", "show", item)["watched"] is True
        assert isinstance(call("home"), dict)

        output = tmp_path / "export.mp4"
        assert call("--dry-run", "item", "export", item, output)["dryRun"]
        assert not output.exists()
        result = call("item", "export", item, output)
        assert result == {"output": str(output), "bytes": movie.stat().st_size}
        assert output.read_bytes() == movie.read_bytes()
        assert run("item", "export", item, output, check=False).returncode == 1
        probe = subprocess.run([
            "ffprobe", "-v", "error", "-show_streams", "-of", "json", str(output),
        ], check=True, capture_output=True, timeout=10)
        stream, = json.loads(probe.stdout)["streams"]
        assert (stream["codec_name"], stream["width"], stream["height"]) == ("h264", 96, 64)
        print(f"Verified MP4 export at {output}")

        connection = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            connection.request("GET", "/")
            with connection.getresponse() as page:
                assert page.status == 200
                assert b"<title>Rubicon</title>" in page.read()
        finally:
            connection.close()
        # A folder locked with a PIN is hidden until the REPL session unlocks it, and the file stays as it was.
        before = movie.read_bytes()
        connection = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            connection.request("POST", "/api/lock/folders", body=json.dumps({"item": item, "pin": "405913"}),
                               headers={"Content-Type": "application/json", "X-Requested-With": "test"})
            with connection.getresponse() as locked:
                assert locked.status == 200
                locked.read()
        finally:
            connection.close()
        assert run("item", "show", item, check=False).returncode == 1
        lines = [f"item show {item}", "lock unlock --pin 000000", "lock unlock --pin 405913",
                 f"item show {item}", "lock status", "lock lock", f"item show {item}"]
        repl = subprocess.run(
            [*self.CLI_BASE, "--port", str(port), "--fixture-dir", str(tmp_path / "data"), "--json", "repl"],
            input="\n".join(lines) + "\n", capture_output=True, text=True, timeout=30,
        )
        out = [json.loads(line) for line in repl.stdout.splitlines()]
        errors = [json.loads(line)["error"] for line in repl.stderr.splitlines()]
        assert out[0] == {"opened": 1}
        assert out[1]["title"] == "Harness Film"
        assert [f["name"] for f in out[2]["unlocked"]] == [movie.name]
        assert out[3] == {"ok": True}
        assert errors == ["Rubicon returned HTTP 404.", "Rubicon returned HTTP 403.", "Rubicon returned HTTP 404."]
        assert "405913" not in repl.stdout + repl.stderr
        assert movie.read_bytes() == before

        assert call("library", "remove", library) == {"ok": True}
        assert call("library", "list") == []

        shows = tmp_path / "shows"
        season = shows / "Harness Show" / "Season 1"
        season.mkdir(parents=True)
        shutil.copyfile(movie, season / "Harness Show S01E01.mp4")
        show_library = call("library", "add", "Shows", "shows", shows)["id"]
        wait_for_scan()
        show, = call("library", "show", show_library)["series"]
        assert show["title"] == "Harness Show"
        assert call("search", "Harness Show")["series"] == [show]
        series = show["id"]
        episode, = call("series", "show", series)["episodes"]
        assert episode["watched"] is False
        assert call("series", "watched", series, "yes") == {"watched": True, "count": 1}
        assert call("item", "show", episode["id"])["watched"] is True
