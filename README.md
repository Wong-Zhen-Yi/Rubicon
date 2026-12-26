# Rubicon

A self-hosted media server, in the spirit of Plex and Jellyfin. Point it at your movie, TV, photo and 3D model folders and watch them in any modern browser on your network. It runs the same way on Windows and Linux.

- **Libraries** for movies and TV shows, built from your folder and file names
- **Photos libraries** from chosen folders or the whole computer, with an album per folder, an All Photos timeline and a full-screen viewer. JPEG, PNG, GIF, WebP, AVIF, BMP, TIFF, HEIC, JPEG XL and camera RAW
- **3D model libraries** with a viewer you can turn, zoom and step through: glTF/GLB, OBJ, STL, PLY, FBX, COLLADA, 3MF, AMF, 3DS, USD/USDZ, VRML, MagicaVoxel, LightWave, and Blender files when Blender is installed
- **Folders locked with a PIN**: hide a movie, show, album, library or any folder behind its own 6-digit PIN, on every device, without touching the files
- **Plays files as they are when the browser can**, and converts them with ffmpeg on the fly when it can't (MKV, HEVC, 10-bit, AC3/DTS audio, and so on)
- **Hardware conversion** with NVIDIA NVENC, Intel Quick Sync, VAAPI, AMD AMF or Apple VideoToolbox
- **Audio track switching, subtitles** (embedded or `.srt`/`.ass`/`.vtt` files next to the video), automatic local Whisper English captions, and burned-in picture subtitles (PGS/VobSub)
- **Resume, continue watching, next up**, and watched state, shared across your devices: start on the TV, finish on your phone. Open pages follow along as another device plays
- **No accounts or passwords.** The computer running the server is trusted; other devices get in by scanning a QR code shown on it
- **GPU upscaling & client-side enhancement**: server-side Vulkan/libplacebo upscaling up to 1080p, 1440p, or 4K with bundled GLSL shaders (`balanced`, `sharp`, `cinematic`, `anime`) and GPU HDR tone mapping, plus browser-side WebGL2 enhancement (`CAS`, `FSR`, `Anime`) on Direct Play
- **Local title translation** via Hermes Agent's local `llama.cpp` (`llama-server`), plus a desktop mini player that keeps playing while you browse
- **A lightweight server and a desktop app.** The server uses Node.js, ffmpeg, and Node's built-in SQLite. The desktop app uses Electron. Paired devices can still use a browser.

## Requirements

- [Node.js](https://nodejs.org) **24 or newer**
- [ffmpeg](https://ffmpeg.org/download.html), including `ffprobe`
- Git for automatic updates

## Security: read this first

- **Use it on your own network only.** Never forward its port on your router or put it on the public internet. To watch away from home, use a VPN such as Tailscale, or an HTTPS reverse proxy that asks for its own sign-in.
- **It listens on your whole network by default** (`0.0.0.0:8420`), and there is no password. Other devices see nothing until they are paired. On a network you share with strangers, such as guest Wi-Fi or a dorm, set `host` to `127.0.0.1`.
- **It speaks plain HTTP.** Anyone on the same network who can watch the traffic can see what you play and copy a paired device's sign-in. A VPN or an HTTPS proxy prevents that.
- **The pairing code doesn't expire.** Anyone who sees the QR code, link or code can pair a device and watch, until you choose **New code**. That doesn't unpair devices, so look through **Settings → Devices** too.
- **Paired devices can watch, not manage.** Let one manage the server only if you trust whoever uses it: see [Pairing devices](#pairing-devices).
- **Behind a reverse proxy on the same computer, set `trustLocal` to `false`.** Otherwise a proxy that doesn't send `X-Forwarded-For` makes every visitor look like this computer.

[SECURITY.md](SECURITY.md) says what is stored, and how to report a problem.

## Quick start

### Windows

1. Install Node.js 24+ from nodejs.org.
2. Get ffmpeg (for example the "release essentials" build from gyan.dev). Either add its `bin` folder to your PATH, or copy `ffmpeg.exe` and `ffprobe.exe` into this project's `bin` folder.
3. Double-click `tray\build.cmd` once. It installs Electron and builds `Rubicon.exe` with the C# compiler built into Windows.
4. Run `Rubicon.exe`. It starts the server and opens Rubicon in its Electron window. Allow Node.js through Windows Firewall when asked if you want other devices to connect. For server controls, right-click the tray icon and choose **Server controls**.

To run the server in a console window instead, double-click `start.cmd` (or run `start.cmd --help` for flags; set `RUBICON_NO_PAUSE=1` in scripts to never pause on error).

### Linux

```sh
sudo apt install ffmpeg        # or dnf/pacman/etc.
# Node 24+: use your distro, nodesource, or nvm
npm ci --prefix desktop --include=dev
npm run --prefix desktop install-runtime
mkdir -p ~/.local/bin
ln -s "$PWD/start.sh" ~/.local/bin/rubicon  # run once from the checkout
rubicon
```

Add `~/.local/bin` to your `PATH` if needed. `rubicon` replaces any background server and Rubicon window already running with new ones, so a launch always shows the installed version.

| Command | Purpose |
| --- | --- |
| `rubicon [options]` | Start the background server and open the Electron window |
| `rubicon serve [options]` | Start the background server without opening a window |
| `rubicon restart [options]` | Replace the unmanaged background server |
| `rubicon status [--json]` | Check whether a server is running for the current data folder |
| `rubicon open <url>` | Open the desktop window at an existing server address |
| `./start.sh [options]` / `node src/main.ts [options]` | Run the server in the foreground with live logs |

Server options accepted by both `node src/main.ts` and `rubicon`: `--port <1-65535>`, `--host <addr>`, `--data-dir <path>`, `--headless`, `--live-web`, `--no-update`, `-V`/`--version`, and `-h`/`--help`.

If systemd already manages your server, use `./start.sh open http://127.0.0.1:8420` with the service's address to open its desktop window. A server started with `--headless` (see [Start at sign-in without a window](#start-at-sign-in-without-a-window)) is also found by plain `rubicon` when both use the same data folder.

To watch from another device, open Rubicon in its browser and pair it using the steps below.

On the computer running the server there's nothing to set up: open the page and add a library from **Settings → Libraries**. Other devices need pairing first (below).

### Browsing and playback

Use the **•••** menu on a card to play a title, change its watched status or add it to **Watchlist**. The watchlist, library filters, grid layout, shelf order and appearance are saved in this browser. On phones, open **More** for Watchlist, Activity and Settings. Choose **Settings → Appearance** to change the theme, accent, poster size and previews.

Hover over the timeline or drag it for a scene preview. Rubicon generates up to 120 preview frames per video version on demand. Double-tap the left or right side of a video to skip ten seconds. The player's gear menu includes speed, chapters, statistics, control locking, Direct Play WebGL2 enhancement, and text subtitle styling. Subtitle timing resets for each video.

Forced subtitles, which translate the lines spoken in another language, come on by themselves when they match the audio you are listening to. So do subtitles the file marks as default, when they are in another language than the audio and you haven't chosen subtitles or **Off** in this browser before. Turn forced subtitles off in the player's subtitle menu and they stay off. Forced subtitles stored as pictures (PGS/VobSub) are drawn into the video, which converts it.

Open **Activity** to see playback sessions, scans, automatic captions, translation and preview work. On the server computer, pause background work between jobs or resume it. Pausing lasts until you resume or restart the server.

### GPU upscaling and video enhancement

Rubicon offers both server-side GPU upscaling and browser-side enhancement:

- **Server-side GPU upscaling (`libplacebo` + Vulkan):** Enable **GPU upscaling** in **Settings → Playback & quality** (or toggle per video on its details page). Videos below your target resolution (`1080p`, `1440p`, or `4K / 2160p`) are upscaled on the server GPU using bundled GLSL shaders in `shaders/` (`cas.glsl`, `sharp-sr.glsl`, `anime-restore.glsl`), with BT.709 color normalization and GPU HDR (`bt.2390`) tone mapping. Choose from four presets: `balanced`, `sharp`, `cinematic`, or `anime`. Compiled shaders are cached in `cache/placebo` inside the data folder. Requires an ffmpeg build with `libplacebo` and a Vulkan-capable GPU; if GPU upscaling fails, Rubicon falls back automatically.
- **Client-side Direct Play enhancement (WebGL2):** For videos playing directly without server conversion, pick **Off**, **CAS**, **FSR**, or **Anime** in the player's gear menu to sharpen and restore detail in real time on the viewing device's GPU (`web/enhance.js`).

### Photos

Add a library of type **Photos** under **Settings → Libraries**. Each folder that holds pictures becomes an album, and every photos library also has **All Photos**: every picture, newest first, grouped by month. Photos are sorted by the date the camera recorded, or by when the file last changed when there is none. Albums open oldest first.

Tick **Search this whole computer** instead of choosing folders to find pictures on every drive. Rubicon leaves out system and program folders (Windows, Program Files, AppData, `/usr`, `/proc` and so on), package and game folders, its own data folder, the folders of your video libraries, and pictures smaller than 256 pixels on their short side, which are mostly icons. A drive that is unplugged keeps its photos in the library until it is back. The search is deliberately light: it reads picture sizes and dates from file headers rather than running ffprobe, handles one file at a time, rests between short bursts of work, and runs any helper program at the lowest priority. A first search of a big disk can take a while; **Activity** shows its progress and can pause it. Automatic rescans of a whole-computer library happen at most once a day; **Scan** in Settings runs one at any time.

Thumbnails are made when someone first looks at a picture and kept in the data folder's `cache/photos`. JPEG, PNG, GIF, WebP, AVIF and BMP files are sent to the browser as they are. TIFF, HEIC/HEIF and JPEG XL are converted to JPEG with ffmpeg; HEIC needs ffmpeg 7.1 or newer. Camera RAW files (DNG, CR2, CR3, NEF, ARW, ORF, RW2, RAF, PEF, SRW and others) are shown from the JPEG preview the camera stores inside them. When ffmpeg can't read a picture and ImageMagick 7 (`magick`) is installed, Rubicon tries that instead. Anything nothing can decode shows a tile with its format.

In the viewer, use the arrow keys or swipe to move between photos, double-click or double-tap to see the picture at full size, pinch or scroll to zoom, and press **I** for details such as the date, size and camera. **Esc**, Back or a swipe down closes it.

### 3D models

Add a library of type **3D models** under **Settings → Libraries**, from chosen folders or with **Search this whole computer**. The search is as light as the one for photos, and it also leaves out files that only share a model's extension, such as the `.obj` files compilers make. Each folder of models is an album, and **All Models** lists every model, most recently changed first.

Sort the folder list by **Largest** to see which folders take the most space, or open a folder or **All Models** and sort by **File size**, largest or smallest first. Models can also be sorted by name or by date changed, and the viewer's next and previous buttons follow the order you chose. Sizes count the model files themselves, not the textures and buffers beside them.

The viewer draws models in the browser with WebGL, on the device's own graphics card: drag to turn the model, right-drag or drag with two fingers to move it, and scroll or pinch to zoom. Use the arrow keys or the side buttons to move between models. **W** shows the wireframe, **R** resets the view, **Space** plays or pauses animations, and **I** shows details such as the triangle count and size. Models that keep their textures and buffers in separate files load them from their own folder; Rubicon serves nothing else from beside a model (and blocks locked subfolders). On a phone, a model over 100 MB (300 MB for GLB and Blender files) asks before loading.

GLB files over 8 MB with large textures open from a lighter copy, with textures of at most 2048 pixels; meshes and animations are unchanged. The server makes it once and keeps it in `cache/models`. The picture button, or **T**, switches to the full-size textures (on a phone, download the file for those). A model with several animations lists them at the bottom of the viewer.

Thumbnails come from the picture a file carries when it has one (Blender and 3MF files usually do). Otherwise the first browser that shows the model draws one and sends it to the server, so every device sees it; models over 50 MB keep a tile with their format until someone opens them, except that computers also draw GLB files, and Blender files with a GLB beside them, up to 300 MB. They are kept in the data folder's `cache/models`.

A Blender (`.blend`) file opens from the GLB of the same name beside it, when that export is no more than two minutes older than the Blender file. Otherwise it is converted to glTF once with Blender, at low priority, with any scripts in the file turned off. Install Blender on the server computer; Rubicon finds it on PATH or where its installer puts it, or set its path in **Settings → Server → Program paths** or with `RUBICON_BLENDER`. Without Blender, an older export is shown if there is one; other Blender files still show their thumbnail.

The 3D viewer uses [three.js](https://threejs.org), kept in `web/vendor/` so it works offline; `scripts/three/README.md` says how to update it.

### Hidden libraries

To tidy up, hide a library with the crossed-out eye beside it in the side bar, **Hide library** on its page, or **Hide** in **Settings → Libraries**. It leaves the side bar, Home (Continue watching and Next up included), Search, Surprise me and Watchlist on every device. Its files, watch history and scans carry on as before, and watchlist entries come back when it does. **Show** in **Settings → Libraries** brings it back.

Hiding isn't private: any paired device can show the library again, and links to its pages still open. Use a lock for that.

### Locked folders

Choose **Lock this movie**, **Lock this show**, **Lock this album**, **Lock this library**, or **Lock this folder** on its page, or **Settings → Locked folders → Lock a folder** on the computer running Rubicon or a device that may manage it, and pick a 6-digit PIN. Each locked folder has its own PIN. Until it's entered, the folder is hidden on every device: its titles, thumbnails, Home shelves, Continue watching, search results, library counts and the folder browser all leave it out, and its pages answer as if it didn't exist.

**Unlock** in the side bar (under **More** on a phone) asks for a PIN and shows every folder that PIN opens, on that device only: unlocking on a phone doesn't unlock the desktop app. A folder stays shown until the device has been idle for 15 minutes, **Lock now** is pressed, the browser closes or the server restarts. Five wrong PINs make a device wait 30 seconds, then twice as long after each wrong one; 20 wrong PINs from all devices within an hour pause unlocking everywhere for an hour.

Local AI features (title translation and automatic Whisper captions) skip locked folders and locked libraries, and AI/CLI automation clients (`X-Rubicon-Agent` / `cli-anything-rubicon`) cannot unlock or read locked folders.

The lock is Rubicon's own: the files on disk aren't moved, renamed, encrypted or given new permissions, and other programs and people using the computer can still open them, along with the thumbnails in the data folder's cache. The PIN is kept only as a scrypt hash in `library.db`. If a PIN is forgotten, someone at the computer running Rubicon can remove that folder's lock in **Settings → Locked folders** by typing where the folder is; locked folders aren't listed anywhere else.

Anyone who can run Rubicon's code from its folder can also remove locks without a PIN, while the server is running or not:

```sh
npm run reset-locks                        # every lock
npm run reset-locks -- "/path/to/folder"   # the lock on one folder
```

It uses the server's data folder, or `RUBICON_DATA_DIR` when that's set: for the systemd service, run it as that service's user with `RUBICON_DATA_DIR=/var/lib/rubicon`. Only the lock rows in `library.db` change, and a running server shows the folders again on its next request.

### Search files and mount drives

Open **Search → Files & folders** on the server computer, or on a device that may [manage the server](#pairing-devices). Choose a server location or enter a full folder path, then search that folder and its subfolders by name. File results open their containing folder. The same search is available under **Browse** when adding or editing a library.

Use **Settings → Storage → Mount drive** to save a drive, share, or folder as a location in Rubicon. It appears in **Locations** for file search and library setup. To index videos on the drive for playback, add a folder from it under **Settings → Libraries**. **Unmount** removes the saved location. Existing libraries keep their configured paths.

On Windows, choose a drive letter, enter a path such as `D:\Media`, or use a UNC share such as `\\NAS\Media`. Shares use the Windows account running Rubicon. When running Rubicon as a service, use a UNC path with an account that has access to the share. Mapped drive letters are tied to the Windows sign-in session. On Linux and macOS, mount the device or share on the server first, then enter its mounted path. See [Microsoft’s guidance on Windows services and mapped drives](https://learn.microsoft.com/en-us/windows/win32/services/services-and-redirected-drives).

## Automatic updates

Rubicon starts with the installed version. It checks GitHub in the background after startup and every 10 minutes while running. When a new commit reaches the official `Main` branch, Rubicon waits for playback sessions, library scans, and current requests to finish. It then fast-forwards the checkout and restarts the server at the same address. Reload an open browser tab or Electron window to pick up the new web interface.

Open **Settings → Server & updates → Software updates** on the server computer, or on a device that may manage it, to see the running version and the last check. **Install updates automatically** saves the server's preference. **Check and install updates** runs a check on demand and installs any eligible update when the server is idle, even if automatic checks are off.

Install with `git clone https://github.com/Wong-Zhen-Yi/Rubicon.git` to get automatic updates. The checkout must be on `Main`, track the official `origin/Main`, and have no changes to tracked files. Existing `master` checkouts are not switched automatically; preserve any local changes or commits before switching to `Main`. Rubicon preserves local commits and edits. It keeps serving the installed version if GitHub is unreachable. If Rubicon runs as a service, its service user needs write access to the checkout.

Pass `--no-update` at launch or set `RUBICON_AUTO_UPDATE=0` in the server's environment to disable the updater for that launch. `npm run dev` also skips it. Set `RUBICON_UPDATE_INTERVAL_SECONDS` to a whole number from 1 to 86400 to change how often Rubicon checks GitHub.

If an update changes the Windows tray app, rebuild it with `tray\build.cmd`. If it changes the Electron dependency, repeat the two `npm` commands from the Linux quick start to refresh the desktop app on either platform.

## Pairing devices

There are no accounts or passwords. Who can watch is decided like this:

- **The computer running the server** is always trusted when you open the page there as `localhost` or by one of its IP addresses.
- **Every other device** (phone, tablet, TV, another computer) has to be paired once, and is then remembered.

On the computer running the server, the privacy splash shows the pairing QR when Rubicon opens. You can also choose **Pair a device** in the Rubicon sidebar or the Windows tray app for a new code or another network address. The QR code and pairing link use Tailscale by default when available. If the other device is off Tailscale, choose a local-network address it can reach.

- **Another PC:** Choose **Copy pairing link** and open it in the other PC's browser. The browser pairs and opens the library. Use the same browser and server address next time.
- **Phone or tablet:** Scan the QR code with the camera and open the link.
- **Manual code:** Open the server address shown in the pairing window and enter the 8-character code.

The same link or code stays active permanently across restarts and can pair multiple devices, even after you close the pairing window. While open, the window shows the most recently paired device. Choose **New code** to replace the link and stop the old one from working.

**Settings → Devices**, the page Settings opens on, lists every paired device with when it was last used, removes them, and holds device preferences such as autoplay. A paired device stays paired, however long it goes unused, until it is removed there, so a phone never has to ask for the pairing code again. Everyone shares one watch history. The browser tab title stays **Rubicon**, so movie and show names do not appear in the device’s browsing history.

Pairing needs the server to accept connections from other devices (`host` set to `0.0.0.0`, the default). The active pairing code is stored in `library.db`.

A paired device can browse, watch, mark things as watched, start a scan, hide a library and lock folders with a PIN. It can't look through the server's folders, add, change or remove libraries, change server settings, install updates or remove other devices, and it isn't told where your files are.

To run the server from your own phone, choose **Let it manage** beside it in **Settings → Devices** on the server computer. **Only watch** takes that back. Even then, only the server computer can pair devices, choose which ones may manage, and set program paths and local models. Devices paired before this existed start out as watch-only.

On Linux, if the pairing dialog says Rubicon only listens on this computer, restart it with `RUBICON_HOST=0.0.0.0 ./start.sh` to listen on the network. For a persistent setting, set `"host": "0.0.0.0"` in `config.json`, or update `RUBICON_HOST` in the launcher or systemd service if it is set there.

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

Library grids use short GIF previews. Rubicon uses poster art or a still when a preview is unavailable or the browser requests reduced motion.

Libraries rescan every 60 minutes by default and when you press **Scan**. Rubicon keeps the catalog and watch progress when a drive or share goes offline, then rescans when it reconnects at the same path. Use a consistent mount path or drive letter for removable storage.

Enable **Move loose episodes and their subtitle files into show subfolders during scans** in **Settings → Server & updates** to organize clearly named episodes directly under a shows library root. Rubicon uses a matching show folder or creates one, moves matching subtitle files and episode artwork, and skips filename collisions. This requires a writable filesystem with hard-link support. Episodes already inside show folders stay where they are.

### Automatic English movie captions

On the computer running Rubicon, go to **Settings → Subtitles & captions → Automatic movie captions** and click **Install automatic captions**. Rubicon downloads the multilingual base model (142 MiB), sets it up with whisper.cpp, and starts caption generation. It reuses a compatible `whisper-cli` if one is already installed. Bundled CPU builds support x64 and ARM64 on glibc-based Linux and Windows. The Windows build requires the Microsoft Visual C++ Redistributable. Other systems can use a compatible `whisper-cli` on PATH or set its path in **Advanced caption settings**. [Microsoft Visual C++ Redistributable](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist/)

Rubicon captions each movie's default audio track in the background (skipping locked folders and locked libraries) and translates non-English dialogue into English. Select **Automatic English captions** in the player. Audio and captions stay on the server. [whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases/tag/b5907) · [Multilingual base model](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin)

### English titles

Titles written in other scripts (Japanese, Chinese, Korean, Cyrillic, Greek, Arabic, Thai and so on) can be shown in English. Each title is translated once by a local `llama.cpp` (`llama-server`) model running on the server computer (following Hermes Agent's local model runtime) and saved in `library.db`, so titles never leave the machine and nothing is translated twice. Locked folders and locked libraries are always skipped.

Start `llama-server` on this computer (default `http://127.0.0.1:18434/v1` with `gemma-4-E4B-it-Q4_K_M`, or let Rubicon auto-discover Hermes's managed server from `~/.hermes/runtimes/llamacpp/server.json` and local `.gguf` models in `~/.hermes/models/`), then press **Translate** next to **Scan all** in **Settings → Libraries**. After that, new titles are translated after each scan. The original title still shows under the English one, and search finds either. Titles in Latin letters (French, Spanish...) are left as they are. Turn English titles off in **Settings → Language & translation**.

## Configuration

Settings live in `config.json` in the data folder:

| OS | Data folder |
| --- | --- |
| Windows | `%APPDATA%\Rubicon` |
| Linux | `~/.local/share/rubicon` (or `$XDG_DATA_HOME`) |

If you used the app when it was called Open Video Stream, Rubicon moves the old `OpenVideoStream` (or `open-video-stream`) folder to the new name the first time it runs. The data folder also holds the database (`library.db`) and cached thumbnails, subtitles, and shaders. The address and port require a restart.

| Key | Default | Meaning |
| --- | --- | --- |
| `host` | `0.0.0.0` | Address to listen on. `127.0.0.1` keeps it to this computer. |
| `port` | `8420` | Port to listen on. |
| `ffmpegPath`, `ffprobePath`, `blenderPath` | empty | Full paths to external binaries. Empty means `bin/`, PATH, or standard install locations. |
| `hwAccel` | `nvenc` | `none` (the processor), `nvenc`, `qsv`, `vaapi`, `amf` or `videotoolbox`. Falls back to another working graphics encoder or the processor. |
| `vaapiDevice` | `/dev/dri/renderD128` | VAAPI render node (Linux). |
| `maxTranscodes` | `4` | Most streams converting at once. |
| `maxHlsCacheBytes` | `4294967296` (4 GiB) | Temporary HLS cache budget. Stops the largest conversions when exceeded. |
| `scanIntervalMinutes` | `60` | Automatic rescan interval. `0` turns it off. |
| `trustLocal` | `true` | Trust browsers on this computer without pairing. Set to `false` behind a local reverse proxy. |
| `translateTitles` | `false` | Show non-Latin titles in English via local `llama-server`. |
| `ollamaUrl` | `http://127.0.0.1:18434/v1` | Local OpenAI-compatible `llama-server` `/v1` base URL (kept as `ollamaUrl` for config compatibility). Loopback addresses only. |
| `translateModel` | `gemma-4-E4B-it-Q4_K_M` | Local GGUF model ID used for title translation. |
| `upscale` | `false` | Upscale videos below `upscaleTarget` on the server GPU with `libplacebo` and Vulkan. |
| `upscalePreset` | `balanced` | Server GPU upscaling preset: `balanced`, `sharp`, `cinematic`, or `anime`. |
| `upscaleTarget` | `1080` | Maximum GPU upscaling target height: `1080`, `1440`, or `2160`. |
| `autoCaptions`, `whisperPath`, `captionModelPath` | `false` / empty | Automatic local `whisper.cpp` English movie captioning. |
| `organizeShows` | `false` | Move loose root episodes and matching subtitles into show subfolders during scans. |

Environment variables override the file (and CLI flags `--port`, `--host`, `--data-dir` override environment variables):

| Variable | Meaning |
| --- | --- |
| `RUBICON_DATA_DIR` | Override data directory |
| `RUBICON_HOST`, `RUBICON_PORT` | Override bind address and listen port |
| `RUBICON_FFMPEG`, `RUBICON_FFPROBE`, `RUBICON_BLENDER` | Override external binary paths |
| `RUBICON_NO_GPU=1` | Draw the desktop window without the graphics card. This also happens by itself for a week after that part of the window fails twice within two minutes |
| `RUBICON_AUTO_UPDATE` | Set to `0` to disable automatic GitHub updates |
| `RUBICON_UPDATE_INTERVAL_SECONDS` | Update check interval in seconds (`1`–`86400`, default `600`) |
| `RUBICON_TRUST_TAILNET` | Set to `1` to trust direct Tailscale peers without pairing |
| `RUBICON_NO_PAUSE` | Set to `1` so `start.cmd` on Windows never pauses on error |

## Running it in the background

**Linux (systemd):** edit `deploy/rubicon.service` (user and paths), then:

```sh
sudo cp deploy/rubicon.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rubicon
```

For VAAPI or Quick Sync, the service user needs access to `/dev/dri` (the unit adds the `video` and `render` groups).

#### Start at sign-in without a window

To have phones able to connect as soon as you sign in, without the desktop window opening, run a headless server as a systemd user service. Edit the paths in `deploy/rubicon-user.service`, then:

```sh
mkdir -p ~/.config/systemd/user
cp deploy/rubicon-user.service ~/.config/systemd/user/rubicon.service
systemctl --user daemon-reload
systemctl --user enable --now rubicon
```

`--headless` (`node src/main.ts --headless`, `./start.sh --headless` or `rubicon serve --headless`) starts the listener with only pairing and paired devices ready. It doesn't check ffmpeg, scan the library or start playback until a paired phone or this computer opens the library. Pairing a device doesn't load it. From then on it is a normal server. Strangers get the pages and a request to pair, and load nothing.

Don't add an XDG autostart entry that opens the window as well. To open the desktop window on the headless server, run `rubicon`: it asks the running server for its address over the launcher socket in the data folder, so it opens that server instead of starting a second one on the same port. `rubicon` leaves a server systemd runs alone; restart the service first if it should run the installed version. The service's data folder (its `RUBICON_DATA_DIR`, if set) must match the one `rubicon` uses. Otherwise use `./start.sh open <address>`. `rubicon restart` won't stop a server systemd runs; use `systemctl --user restart rubicon`.

**Windows:** use the tray app below and tick **Start with Windows**. To run the server before anyone signs in, wrap `node src\main.ts` (started in this folder) as a Windows service with [NSSM](https://nssm.cc) or [WinSW](https://github.com/winsw/winsw) instead.

### Windows tray app

`Rubicon.exe` (built by `tray\build.cmd`) runs the server hidden and puts an icon in the notification area. The play triangle is gold while the server runs and grey when it's stopped.

- **Click the icon** to open the [desktop window](#desktop-window). **Exit** closes the window too.
- **Right-click the icon** for Open Rubicon, Pair a device, Server controls, Start/Stop/Restart, Start with Windows, and Exit.
- **Server controls** shows status, the addresses to open on other devices, Start/Stop/Restart, the data folder, and the live server log.
- **Pair a device** shows a copyable browser link, QR code and manual code. The tray app proves it's allowed with a secret it gives the server each time it starts it.
- **Closing the window** leaves the server running in the tray. **Exit** stops the server cleanly; if it doesn't stop within 8 seconds, it's killed along with any ffmpeg it started.
- **Start with Windows** adds an entry to Task Manager → Startup apps that starts the app in the tray at sign-in. You can switch it on or off in either place. From a script: `Rubicon.exe --enable-startup` or `--disable-startup`.
- The log is also written to `server.log` in the data folder.
- It uses the first Node.js 24+ it finds: `RUBICON_NODE`, then `C:\Program Files\nodejs`, then PATH.

Keep the exe in the project folder, because it runs `src\main.ts` from there. If you move the folder, run the exe once from its new location and the startup entry follows it. Exit the app before you rebuild it.

### Desktop window

`desktop/` is the [Electron](https://www.electronjs.org) app used by the normal desktop launcher. It can also connect to a server you started separately.

```sh
cd desktop
npm start        # opens http://127.0.0.1:8420, or RUBICON_PORT
npm start -- http://127.0.0.1:9000   # or any address
```

- It opens a single window; opening it again brings that window forward. Size and position are remembered.
- If Electron cannot start, the desktop launcher reports the startup error. On Linux, Electron requires a working Chromium sandbox on the host.
- While the server is stopped or starting, it shows a waiting page and connects as soon as the server answers.
- Links to other sites open in your browser. F11 toggles full screen, F5 or Ctrl+R reloads, Ctrl+plus/minus/0 zooms, and F12 opens the developer tools.
- Its browser profile (cache, cookies, window size) is kept in `desktop` inside the data folder.

## How playback works

When you press play, the browser reports which codecs it can decode and the server picks the lightest option:

1. **Direct play.** MP4/WebM files the browser supports are streamed untouched, with normal seeking (and optional WebGL2 enhancement in the browser).
2. **Repackaging.** The video is fine but the container or audio isn't (an H.264 MKV with AC3 audio, say). ffmpeg copies the video and converts only the audio, which barely uses the CPU.
3. **Converting.** The video codec isn't supported, or you picked a lower quality, or you enabled server-side GPU upscaling, or you're burning in picture subtitles. ffmpeg re-encodes to H.264, using the GPU unless `hwAccel` is `none`.

Rubicon creates a short-lived playback session per stream with a random session URL, so mobile media players (iOS Safari, Chrome/Firefox on iOS, in-app browsers, and Android WebViews) do not fail when they omit cookies on media requests. When a video needs repackaging or conversion, Apple browsers play it as native HLS (`master.m3u8`), and Android and desktop browsers stream the same fMP4 HLS segments through MediaSource Extensions (`web/hls.js`) with automatic segment retries and buffer eviction. If the chosen encoder isn't available, the server tries the computer's other graphics encoders and then the processor. If an encoder fails while converting, the processor takes over. Browsers without H.264/AAC or MediaSource support can still fall back to progressive MP4 or WebM (VP8 + Opus).

Converted video is sent as it's produced. Seeking within what has arrived is instant; seeking further restarts ffmpeg at the new point. The player shows which mode it's using in the bottom bar.

## Development

```sh
npm run dev                # restarts on file changes
npm run check              # verify 0 circular imports, SKILL.md parity, and shader headers
npm run typecheck          # type-check src/, test/ and scripts/ (about a second after the first run)
npm run test:unit          # fast unit tests (no ffmpeg/Chrome needed)
npm run test:changed       # only the tests that can notice your changes
npm test                   # full test suite (unit + integration with ffmpeg/Chrome)
npm run fixture -- --seed  # isolated synthetic server for agent/CLI testing
npm run describe-api       # JSON manifest of contracted API routes (--md for Markdown)
```

[docs/architecture.md](docs/architecture.md) explains how the parts fit together. Node runs the TypeScript in `src/` directly (type stripping), so there is no build step. The web client in `web/` is plain JavaScript modules with no framework or bundler.

| Path | What it does |
| --- | --- |
| `src/main.ts`, `src/detach.ts`, `src/update.ts` | Server CLI, background launcher (`serve`, `restart`, `status`, `open`), and Git updates |
| `src/server.ts`, `src/http.ts` | HTTP server, auth/agent gates, router, and headless lazy loading |
| `src/api.ts`, `src/routes/` | JSON API facade and domain route handlers (`pairing`, `catalog`, `playback`, `lock`, `settings`) |
| `src/contracts/` | Runtime-validated JSON contracts and schema descriptors across all five API domains |
| `src/scanner.ts`, `src/parse.ts`, `src/translate.ts` | Library scanning, file name parsing, and local Hermes `llama-server` title translation |
| `src/media.ts`, `src/media/` | Playback decisions, streaming, GPU upscaling, captions, photos, 3D models, thumbnails |
| `shaders/` | Bundled `libplacebo` GLSL upscaling shaders (`cas.glsl`, `sharp-sr.glsl`, `anime-restore.glsl`) |
| `src/ffmpeg.ts`, `src/encoders.ts` | Running ffmpeg, and choosing a hardware or CPU encoder |
| `src/auth.ts`, `src/db.ts`, `src/config.ts`, `src/lock.ts` | Paired devices, SQLite schema, config file, and PIN-locked folders |
| `src/events.ts`, `src/pairing.ts`, `src/qr.ts`, `src/network.ts` | Live watch-state SSE, permanent pairing codes, QR encoder, and network discovery |
| `web/` | Browser client: `app.js`, `nav.js`, `cards.js`, `player.js`, `enhance.js`, `settings.js`, `live.js` |
| `scripts/` | Synthetic fixture server, repo health check, API manifest generator, and lock reset tool |
| `agent-harness/` | Isolated Python CLI (`cli-anything-rubicon`) for synthetic-library automation |
| `desktop/` | Electron desktop app that shows the web client (`main.js`) |
| `tray/` | Windows tray app (C# 5 / WinForms, built by `build.ps1` with the in-box `csc.exe`) |

## Known limitations

- No online metadata yet (posters, descriptions and cast from TMDB/TVDB); titles come from file names.
- When the video is copied rather than re-encoded, a seek lands on the nearest keyframe at or before the point you picked.
- It doesn't serve HTTPS itself (see [Security](#security-read-this-first)). Behind an HTTPS proxy that sets `X-Forwarded-Proto`, the cookie is marked `Secure`.
