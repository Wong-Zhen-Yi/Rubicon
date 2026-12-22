# Test plan

- `test_core.py` covers:
  - Port and timeout validation, required `--port`/`--fixture-dir`, and environment variable defaults (`RUBICON_CLI_PORT`, `RUBICON_FIXTURE_DIR`, `RUBICON_CLI_JSON`, `RUBICON_CLI_TIMEOUT`).
  - Agent identification headers (`X-Rubicon-Agent` and `X-Requested-With`), absence of `X-Rubicon-Unlock`, and removal of `lock unlock`.
  - Fixture directory verification without echoing server `dataDir` (`FIXTURE_MISMATCH`), and single-check caching across REPL commands.
  - Structured JSON error parsing (`error`, `status`, `code`) for server errors and Click `UsageError`/`BadParameter` errors in `--json` mode.
  - Non-interactive piped REPL exit codes and `--fail-fast` behavior, plus Windows REPL tokenization.
  - Complete command coverage: `library`, `scan`, `item` (`chapters`, `plan`, `progress --duration`, `watched`, `export`), `series` (`--season`), `album`, `photo`, `model`, `play`, `activity`, `settings`, `upscale`, `translate`, `devices`, and `lock`.
  - Atomic export cleanup, partial stream detection, and local write error reporting.
  - Human-readable formatter output in non-`--json` mode.
- `test_full_e2e.py` starts an isolated synthetic Rubicon server on an OS-assigned loopback port with an `mkdtemp` data directory and generated synthetic media (MP4 video, PNG photo, OBJ model):
  - Verifies fixture guard rejection, settings/upscale/activity/translate/devices, movies/shows/photos/models workflows, playback session lifecycle, and atomic media/photo/model exports.
  - Verifies locked-folder protection: `lock unlock` is absent from the CLI, `POST /api/lock/unlock` with `X-Rubicon-Agent` returns `403 AGENT_FORBIDDEN`, presenting a human unlock token with `X-Rubicon-Agent` still returns `404` on locked items, and piped REPL exits non-zero on error.

## Running tests

From the checkout root inside the harness virtual environment:

```sh
CLI_ANYTHING_FORCE_INSTALLED=1 python -m pytest agent-harness/cli_anything/rubicon/tests -v
```
