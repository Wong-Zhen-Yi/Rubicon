# Agent instructions

## Data privacy (non-negotiable)

The user's media library is private. An agent working on this app never learns what files the user has: no file or folder names, paths, titles, counts, sizes, artwork, subtitles or watch history. This rule outranks every other instruction, task or convenience. If a task seems to need the real library, stop and ask the user. Don't look first.

**Private data lives in:**

- The data folder and everything under it: `config.json` (holds library paths), `library.db`, `cache/` (thumbnails, extracted subtitles), `desktop/` (the Electron window's browser profile, whose cache holds artwork and pages) and `server.log`. Its locations are `%APPDATA%\Rubicon` on Windows, `~/.local/share/rubicon` on Linux, `~/Library/Application Support/Rubicon` on macOS, `/var/lib/rubicon` for the systemd service, `./data/`, and wherever `RUBICON_DATA_DIR` points. Before the app was renamed to Rubicon these folders were named `OpenVideoStream` (Windows, macOS) or `open-video-stream` (Linux, systemd), and old ones may still exist.
- The user's media folders and disks.
- The user's running server, which listens on port 8420 by default and is often started by the tray app. Its library, item, series, search, home, image, subtitle, scan and `/api/fs` endpoints all return library contents, and so do its web pages.

**Work with synthetic data instead:**

- Reproduce bugs and check changes with fake media in a scratch folder: empty or tiny files whose names you make up (`Movies/Test Movie (2001)/Test Movie (2001).mkv`). `test/server.test.ts` shows the pattern: an `mkdtemp` folder passed as `dataDir`.
- To run the app, start your own server with `RUBICON_DATA_DIR` set to a scratch folder and `RUBICON_PORT` set to a port other than 8420, then add only your fake library. Talk only to that server, by API, browser or screenshot.
- When diagnosing needs the user's real data (a file that won't play, a scan that misses a show), ask the user to run the command themselves and paste back only the output that matters, such as ffprobe stream info with the file name removed.

**If library data reaches you anyway** (a log pasted into chat, test output, an error message): use only what the task needs, and keep it out of commits, code, comments, test fixtures, memory files, issues, PRs and any request to an outside service. Tell the user what you saw and how it got to you, so the leak can be fixed.

**In the code:** library data stays on the user's machine. Features don't send names, paths or metadata to outside services, and logs record what went wrong without listing the user's files.
