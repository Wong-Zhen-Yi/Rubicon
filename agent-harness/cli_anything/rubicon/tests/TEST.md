# Test plan

- `test_core.py` covers port validation, fixture identity checks, dry runs,
  JSON error handling, redirects, export cleanup, local write failures, Windows
  REPL tokenization, and REPL dispatch using Click and simulated HTTP responses.
- `test_full_e2e.py` starts Rubicon on an OS-assigned loopback port with an
  isolated data directory. FFmpeg generates a short H.264 fixture. The installed
  command adds and scans the fixture library, searches and inspects a movie,
  checks its playback plan, records watch state, and exports the original.
  The test verifies byte identity and probes the exported codec and dimensions.
- The installed workflow first checks that a mismatched `--fixture-dir` is
  refused. It also verifies dry runs and removal. It checks that
  the backend serves the web entry point using the same instance.

## Test results

Linux, Node.js 26.13.1, Python 3.14.4. All 16 tests passed using the installed console script.

```text
============================= test session starts ==============================
platform linux -- Python 3.14.4, pytest-9.2.0, pluggy-1.7.0
rootdir: /home/wong2014/Documents/GitHub/Open Video Stream/agent-harness
configfile: pyproject.toml
collecting ... collected 16 items

agent-harness/cli_anything/rubicon/tests/test_core.py::test_reject_port[0] PASSED [  6%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_reject_port[8420] PASSED [ 12%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_reject_port[65536] PASSED [ 19%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_port_required PASSED [ 25%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_dry_run_has_no_request PASSED [ 31%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_backend_response_errors[302-HTTP 302] PASSED [ 38%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_backend_response_errors[200-invalid JSON] PASSED [ 44%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_partial_export_cleans_up PASSED [ 50%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_repl_dispatches_commands_and_retains_options PASSED [ 56%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_refuses_server_with_other_data_dir PASSED [ 62%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_accepts_server_with_fixture_data_dir PASSED [ 69%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_fixture_dir_required PASSED [ 75%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_windows_repl_keeps_backslashes PASSED [ 81%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_export_write_failure_names_output PASSED [ 88%]
agent-harness/cli_anything/rubicon/tests/test_full_e2e.py::TestCLISubprocess::test_help PASSED [ 94%]
agent-harness/cli_anything/rubicon/tests/test_full_e2e.py::TestCLISubprocess::test_movie_and_series_workflow PASSED [100%]

============================== 16 passed in 4.97s ==============================
```

The tests cover the movie and series flows and check the web entry point over HTTP. Interactive browser playback, transcoding, and native Windows and macOS were outside this run. Windows REPL tokenization is unit-tested on Linux.
