# Open Video Stream

A self-hosted media server, in the spirit of Plex and Jellyfin. Point it at your movie and TV folders and watch them in any modern browser on your network. It runs the same way on Windows and Linux.

- **Libraries** for movies and TV shows, built from your folder and file names
- **Plays files as they are when the browser can**, and converts them with ffmpeg on the fly when it can't (MKV, HEVC, 10-bit, AC3/DTS audio, and so on)
- **Hardware conversion** with NVIDIA NVENC, Intel Quick Sync, VAAPI, AMD AMF or Apple VideoToolbox
- **Audio track switching, subtitles** (embedded or `.srt`/`.ass`/`.vtt` files next to the video), and burned-in picture subtitles (PGS/VobSub)
- **Resume, continue watching, next up**, and watched state, kept separately for each person
- **Multiple accounts** with administrator and regular roles
- **No dependencies beyond Node.js and ffmpeg.** Nothing to `npm install`; the database is SQLite, built into Node.

## Requirements

- [Node.js](https://nodejs.org) **24 or newer**
- [ffmpeg](https://ffmpeg.org/download.html), including `ffprobe`

## Quick start

### Windows

1. Install Node.js 24+ from nodejs.org.
2. Get ffmpeg (for example the "release essentials" build from gyan.dev). Either add its `bin` folder to your PATH, or copy `ffmpeg.exe` and `ffprobe.exe` into this project's `bin` folder.
3. Double-click `start.cmd`. Allow Node.js through Windows Firewall when asked if you want other devices to connect.
4. Open <http://localhost:8420>.

### Linux

```sh
sudo apt install ffmpeg        # or dnf/pacman/etc.
# Node 24+: use your distro, nodesource, or nvm
./start.sh
```

Then open <http://localhost:8420>, or `http://<server-ip>:8420` from another device.

On first visit you create the administrator account, then add a library from **Settings → Libraries**. The folder picker browses the server's disks (drive letters on Windows).

## Organising your files

The scanner reads folder and file names. This layout works best:

```
Movies/
  Heat (1995)/
    Heat (1995).mkv
    Heat (1995).en.srt          ← subtitle file, language from the name
    poster.jpg                  ← optional artwork
  The.Matrix.1999.1080p.BluRay.x264.mkv   ← release names are cleaned up

Shows/
  Severance/
    poster.jpg
    Season 1/
      Severance.S01E01.Good.News.About.Hell.mkv
      Severance - 1x02 - Half Loop.mkv
    Specials/
      Severance.S00E01.mkv
```

- Shows: the first folder under the library root is the show. `Season N` (or `S1`, `Series 1`, `Specials`) folders set the season when the file name doesn't. `S01E02`, `1x02`, and leading episode numbers are recognised.
- Artwork: `poster.jpg`/`folder.jpg`/`cover.jpg` in the movie or show folder, or an image with the same name as the video. Without one, a frame from the video is used.
- Folders named `sample`, hidden folders, and NAS system folders (`@eaDir`, `$RECYCLE.BIN`) are skipped.

Libraries rescan every 60 minutes by default and when you press **Scan**. If a library folder can't be reached (an unplugged drive or offline share), its items are kept rather than removed.

## Configuration

Settings live in `config.json` in the data folder:

| OS | Data folder |
| --- | --- |
| Windows | `%APPDATA%\OpenVideoStream` |
| Linux | `~/.local/share/open-video-stream` (or `$XDG_DATA_HOME`) |

The data folder also holds the database (`library.db`) and cached thumbnails and subtitles. Most settings can be changed in **Settings → Server**; the address and port need a restart.

| Key | Default | Meaning |
| --- | --- | --- |
| `host` | `0.0.0.0` | Address to listen on. `127.0.0.1` keeps it to this computer. |
| `port` | `8420` | Port to listen on. |
| `ffmpegPath`, `ffprobePath` | empty | Full paths to the binaries. Empty means `bin/`, then PATH. |
| `hwAccel` | `none` | `none`, `nvenc`, `qsv`, `vaapi`, `amf` or `videotoolbox`. |
| `vaapiDevice` | `/dev/dri/renderD128` | VAAPI render node (Linux). |
| `maxTranscodes` | `4` | Most streams converting at once. |
| `scanIntervalMinutes` | `60` | Automatic rescan interval. `0` turns it off. |

Environment variables override the file: `OVS_DATA_DIR`, `OVS_HOST`, `OVS_PORT`, `OVS_FFMPEG`, `OVS_FFPROBE`.

## Running it in the background

**Linux (systemd):** edit `deploy/open-video-stream.service` (user and paths), then:

```sh
sudo cp deploy/open-video-stream.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now open-video-stream
```

For VAAPI or Quick Sync, the service user needs access to `/dev/dri` (the unit adds the `video` and `render` groups).

**Windows:** the simplest option is Task Scheduler: create a task that runs at log on (or at startup, "run whether user is logged on or not") with program `node`, arguments `src\main.ts`, and "Start in" set to this folder. To run it as a proper Windows service, wrap the same command with [NSSM](https://nssm.cc) or [WinSW](https://github.com/winsw/winsw).

## How playback works

When you press play, the browser reports which codecs it can decode and the server picks the lightest option:

1. **Direct play.** MP4/WebM files the browser supports are streamed untouched, with normal seeking.
2. **Repackaging.** The video is fine but the container or audio isn't (an H.264 MKV with AC3 audio, say). ffmpeg copies the video and converts only the audio, which barely uses the CPU.
3. **Converting.** The video codec isn't supported, or you picked a lower quality, or you're burning in picture subtitles. ffmpeg re-encodes to H.264, using the GPU if `hwAccel` is set.

Converted streams are fragmented MP4 sent as they're produced. Seeking within what has arrived is instant; seeking further restarts ffmpeg at the new point. The player shows which mode it's using in the bottom bar.

## Development

```sh
npm run dev     # restarts on file changes
npm test        # unit tests, plus an end-to-end test that uses ffmpeg
```

Node runs the TypeScript in `src/` directly (type stripping), so there is no build step. The web client in `web/` is plain JavaScript modules with no framework or bundler.

| Path | What it does |
| --- | --- |
| `src/main.ts` | HTTP server, auth gate, startup |
| `src/api.ts` | JSON API routes |
| `src/scanner.ts`, `src/parse.ts` | Library scanning and file name parsing |
| `src/media.ts`, `src/ffmpeg.ts` | Playback decisions, streaming, conversion, subtitles, thumbnails |
| `src/auth.ts`, `src/db.ts`, `src/config.ts` | Accounts and sessions, SQLite schema, config file |
| `web/` | Browser client: `app.js` (views), `player.js`, `settings.js` |

## Known limitations

- No online metadata yet (posters, descriptions and cast from TMDB/TVDB); titles come from file names.
- Safari and iOS are picky about streamed fragmented MP4, so converted streams may not play there. HLS output would fix this.
- When the video is copied rather than re-encoded, a seek lands on the nearest keyframe at or before the point you picked.
- Use it on your home network or behind a VPN or HTTPS reverse proxy. It doesn't serve HTTPS itself.
