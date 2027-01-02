# Test plan

- `test_core.py` covers port validation, dry runs, JSON error handling, redirects,
  export cleanup, and REPL dispatch using Click and simulated HTTP responses.
- `test_full_e2e.py` starts Rubicon on an OS-assigned loopback port with an
  isolated data directory. FFmpeg generates a short H.264 fixture. The installed
  command adds and scans the fixture library, searches and inspects a movie,
  checks its playback plan, records watch state, and exports the original.
  The test verifies byte identity and probes the exported codec and dimensions.
- The installed workflow also verifies dry runs and removal. It checks that
  the backend serves the web entry point using the same instance.

## Test results

Linux, Node.js 26.13.1, Python 3.14.4. All 11 tests passed using the installed console script.

```text
============================= test session starts ==============================
platform linux -- Python 3.14.4, pytest-9.2.0, pluggy-1.7.0 -- /tmp/rubicon-cli-venv.DICta8/bin/python
cachedir: .pytest_cache
rootdir: /home/wong2014/Documents/GitHub/Open Video Stream/agent-harness
configfile: pyproject.toml
collecting ... collected 11 items

agent-harness/cli_anything/rubicon/tests/test_core.py::test_reject_port[0] PASSED [  9%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_reject_port[8420] PASSED [ 18%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_reject_port[65536] PASSED [ 27%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_port_required PASSED [ 36%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_dry_run_has_no_request PASSED [ 45%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_backend_response_errors[302-HTTP 302] PASSED [ 54%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_backend_response_errors[200-invalid JSON] PASSED [ 63%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_partial_export_cleans_up PASSED [ 72%]
agent-harness/cli_anything/rubicon/tests/test_core.py::test_repl_dispatches_commands_and_retains_options PASSED [ 81%]
agent-harness/cli_anything/rubicon/tests/test_full_e2e.py::TestCLISubprocess::test_help PASSED [ 90%]
agent-harness/cli_anything/rubicon/tests/test_full_e2e.py::TestCLISubprocess::test_movie_and_series_workflow PASSED [100%]

============================== 11 passed in 2.43s ==============================
```

The tests cover the movie and series flows and check the web entry point over HTTP. Interactive browser playback, transcoding, Windows, and macOS were outside this run.
