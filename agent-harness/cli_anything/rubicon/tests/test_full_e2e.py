"""Exercise the installed CLI using the real Rubicon server and generated media."""

from http.client import HTTPConnection
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

import pytest

ROOT = Path(__file__).resolve().parents[4]

# Minimal valid 1x1 RGB PNG.
TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
    b"\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
)

TINY_OBJ = b"# Synthetic cube\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"


def _resolve_cli(name):
    executable = shutil.which(name)
    if executable:
        print(f"Using installed command {executable}")
        return [executable]
    if os.environ.get("CLI_ANYTHING_FORCE_INSTALLED") == "1":
        raise RuntimeError(f"{name} must be installed and on PATH")
    return [sys.executable, "-m", "cli_anything.rubicon"]


def _http_json(port: int, method: str, path: str, body=None, headers=None):
    conn = HTTPConnection("127.0.0.1", port, timeout=10)
    hdrs = {"X-Requested-With": "test"}
    if headers:
        hdrs.update(headers)
    payload = None
    if body is not None:
        hdrs["Content-Type"] = "application/json"
        payload = json.dumps(body).encode()
    try:
        conn.request(method, path, body=payload, headers=hdrs)
        with conn.getresponse() as resp:
            raw = resp.read()
            cookie = None
            for set_cookie in resp.headers.get_all("Set-Cookie") or []:
                first = set_cookie.split(";", 1)[0].strip()
                if first.startswith("rubicon_unlock="):
                    cookie = first.split("=", 1)[1]
            return resp.status, json.loads(raw) if raw else None, cookie
    finally:
        conn.close()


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

    def test_movie_gallery_playback_and_lock_protection(self, fixture_server, tmp_path):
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
            for _ in range(80):
                status = call("scan", "status")
                if not status["running"]:
                    assert status["errors"] == []
                    return
                time.sleep(0.05)
            pytest.fail("Rubicon did not finish scanning")

        # Fixture guard refuses mismatched data directory without leaking server path.
        refused = run("library", "list", check=False, fixture_dir=movie.parent)
        assert refused.returncode == 1
        err = json.loads(refused.stderr)
        assert err["code"] == "FIXTURE_MISMATCH"
        assert str(tmp_path / "data") not in err["error"]

        # Basic status, settings, upscale, activity, translate, devices.
        me = call("status")
        assert (me["local"], me["device"]) == (True, None)
        assert "config" in call("settings", "get")
        assert call("settings", "set", "upscalePreset", "sharp")["config"]["upscalePreset"] == "sharp"
        upscale = call("upscale", "status")
        assert upscale["preset"] == "sharp"
        assert "paused" in call("activity", "status")
        assert call("activity", "pause") == {"ok": True}
        assert call("activity", "resume") == {"ok": True}
        assert "running" in call("translate", "status")
        assert isinstance(call("devices", "list"), list)

        # Movies library workflow.
        assert call("--dry-run", "library", "add", "Fixture", "movies", movie.parent)["dryRun"]
        assert call("library", "list") == []
        library = call("library", "add", "Fixture", "movies", movie.parent)["id"]
        wait_for_scan()
        call("library", "update", library, "Renamed Fixture", movie.parent)
        wait_for_scan()
        assert call("scan", "start", library)["startedAt"]
        wait_for_scan()
        assert call("library", "list")[0]["name"] == "Renamed Fixture"
        items = call("library", "show", library, "--sort", "title", "--order", "asc")["items"]
        assert len(items) == 1
        assert call("search", "Harness Film")["movies"] == items
        assert call("search", "% & ?")["movies"] == []
        item = items[0]["id"]
        assert call("item", "show", item)["title"] == "Harness Film"
        assert isinstance(call("item", "chapters", item), list)
        assert call("item", "plan", item, "--video-codecs", "h264",
                    "--containers", "mp4")["mode"] == "direct"
        assert call("item", "progress", item, "0.5", "--duration", "2")["position"] == 0.5
        assert call("item", "show", item)["position"] == 0.5
        assert call("item", "watched", item, "yes") == {"watched": True}
        assert call("item", "show", item)["watched"] is True
        assert isinstance(call("home"), dict)

        # Playback session start / status / stop.
        session = call("play", "start", item, "--video-codecs", "h264", "--containers", "mp4")
        assert session["mode"] == "direct"
        sid = session["sessionId"]
        assert call("play", "status", sid)["mode"] == "direct"
        assert call("play", "stop", sid) == {"ok": True}

        # Export original video and verify bytes + ffprobe.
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

        # Locked-folder model/agent protection:
        # 1) Lock the folder from a normal local client.
        before = movie.read_bytes()
        status, _, _ = _http_json(port, "POST", "/api/lock/folders", {"item": item, "pin": "405913"})
        assert status == 200
        # 2) CLI cannot see locked item, has no `lock unlock` command, and sees empty unlocked list.
        hidden = run("item", "show", item, check=False)
        assert hidden.returncode == 1
        assert json.loads(hidden.stderr)["status"] == 404
        no_unlock = run("lock", "unlock", check=False)
        assert no_unlock.returncode == 2
        assert call("lock", "status")["unlocked"] == []
        # 3) Even direct API calls with X-Rubicon-Agent are denied unlock (403 AGENT_FORBIDDEN)
        #    and cannot read locked items even when presenting a valid human unlock token.
        agent_headers = {"X-Rubicon-Agent": "cli-anything-rubicon", "X-Requested-With": "cli-anything-rubicon"}
        deny_status, deny_body, _ = _http_json(port, "POST", "/api/lock/unlock", {"pin": "405913"}, headers=agent_headers)
        assert deny_status == 403
        assert deny_body.get("code") == "AGENT_FORBIDDEN"
        human_status, _, human_token = _http_json(port, "POST", "/api/lock/unlock", {"pin": "405913"})
        assert human_status == 200 and human_token
        sneak_status, _, _ = _http_json(
            port, "GET", f"/api/items/{item}",
            headers={**agent_headers, "X-Rubicon-Unlock": human_token},
        )
        assert sneak_status == 404
        assert movie.read_bytes() == before

        # Piped REPL returns non-zero when a command fails.
        repl = subprocess.run(
            [*self.CLI_BASE, "--port", str(port), "--fixture-dir", str(tmp_path / "data"), "--json", "repl"],
            input=f"lock status\nitem show {item}\n",
            capture_output=True, text=True, timeout=30,
        )
        assert repl.returncode == 1
        assert json.loads(repl.stdout.splitlines()[0])["unlocked"] == []
        assert json.loads(repl.stderr.splitlines()[0])["status"] == 404

        assert call("library", "remove", library) == {"ok": True}
        assert call("library", "list") == []

        # Photos and 3D models workflow.
        photos_dir = tmp_path / "photos" / "AlbumOne"
        photos_dir.mkdir(parents=True)
        (photos_dir / "sample.png").write_bytes(TINY_PNG)
        photo_lib = call("library", "add", "Pics", "photos", photos_dir.parent)["id"]
        wait_for_scan()
        photo_page = call("photo", "list", photo_lib, "--limit", "10")
        assert len(photo_page["photos"]) == 1
        photo_id = photo_page["photos"][0]["id"]
        album_id = photo_page["photos"][0]["albumId"]
        assert call("photo", "show", photo_id)["name"] == "sample.png"
        assert len(call("album", "show", album_id)["photos"]) == 1
        exported_photo = tmp_path / "exported.png"
        assert call("photo", "export", photo_id, exported_photo)["bytes"] == len(TINY_PNG)
        assert exported_photo.read_bytes() == TINY_PNG

        models_dir = tmp_path / "models" / "Shapes"
        models_dir.mkdir(parents=True)
        (models_dir / "cube.obj").write_bytes(TINY_OBJ)
        model_lib = call("library", "add", "Models", "models", models_dir.parent)["id"]
        wait_for_scan()
        model_page = call("model", "list", model_lib, "--limit", "10")
        assert len(model_page["models"]) == 1
        model_id = model_page["models"][0]["id"]
        assert call("model", "show", model_id)["name"] == "cube.obj"
        exported_model = tmp_path / "exported.obj"
        assert call("model", "download", model_id, exported_model)["bytes"] == len(TINY_OBJ)
        assert exported_model.read_bytes() == TINY_OBJ

        # Shows library + season watched workflow.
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
        assert call("series", "watched", series, "yes", "--season", "1") == {"watched": True, "count": 1}
        assert call("item", "show", episode["id"])["watched"] is True
