# OpenCutStudio

A local video editor built from [Specifications.md](Specifications.md). React and TypeScript provide the editing workspace; an Express backend owns project operations, recovery, media processing, export jobs, and an authenticated MCP server.

## Electron desktop app

On Windows, double-click **Open OpenCutStudio.cmd** in the project folder. It opens the packaged app immediately when available; otherwise it installs missing dependencies, builds, and opens Electron. The launcher works even when started from another folder.

On Linux, run `npm ci` and `npm run package:electron` once, then open **Open OpenCutStudio.sh** with your file manager’s **Run** action or run `./Open\ OpenCutStudio.sh` from a terminal. For standalone distribution, build an AppImage with `npm run dist:electron`, mark it executable with `chmod +x`, and run it directly.

Requires **Node.js 22.12+** for development and **FFmpeg with ffprobe** on your PATH for media import/export. Packaged apps include Electron and the backend; users do not need Node.js. FFmpeg and ffprobe are still required separately, or can be configured with `FFMPEG_PATH` and `FFPROBE_PATH`.

```sh
npm install
npm run electron
```

This builds and opens the desktop editor. `npm run dev:electron` is an alias for the same build-and-launch workflow; relaunch after changing code. Electron starts its own loopback backend on a free port, so the browser version can run alongside it. **Connect assistant** shows the actual MCP URL and token. Set `PORT` before launching if your MCP client needs a fixed port.

Every launch opens a light project library with **Home** and **Projects** navigation, video thumbnails, search, and sorting. Click a card to resume editing, or click **New project**, enter a name, choose a drive or parent folder, and click **Create project**. Each project has its own media, timeline, and undo/redo history. Existing folders are never overwritten during creation. The **Import** menu opens an existing folder or a named saved project file. Use the editor home link or **File → Open project** (Ctrl/Cmd+O) to return to the library. Unavailable folders remain listed so you can reconnect their drive.

The recent-project list lives in Electron's user-data folder. The original workspace remains available there: `%APPDATA%/OpenCutStudio/data` on Windows, `~/Library/Application Support/OpenCutStudio/data` on macOS, and `~/.config/OpenCutStudio/data` on Linux (or under `$XDG_CONFIG_HOME`). Override the initial workspace with `VIDEO_EDITOR_DATA_DIR`. Desktop storage is separate from the browser version's `.data` folder by default; set that variable to an **absolute path** to your existing `.data` folder to use existing work. Run only one editor against the same project directory at a time.

Existing installations reuse their previous `OpenCut` user-data folder when the new `OpenCutStudio` folder does not exist, preserving saved projects, media, and project-folder preferences.

Project-file downloads use a native Save dialog. The export dialog lets you choose a format, filename, and save location before rendering; the finished video is saved there automatically. Media import and project-folder selection use native pickers. Closing the app cancels background jobs, saves a clean recovery state, and stops the backend. A second launch focuses the existing desktop window.

Exports default to **High** quality, **60 fps**, and **Project size** to preserve the canvas resolution. These defaults also apply to REST/MCP exports when those options are omitted. You can choose other settings explicitly; reopening the export dialog keeps your choices for the current session.

Use **File → Project folder** to see the active project path or copy that project to an empty folder on another drive. The original folder is kept. Wait for imports and exports to finish before switching or copying projects, and allow enough space for the copy. New projects always use the parent folder chosen in the new-project form. An explicit `VIDEO_EDITOR_DATA_DIR` overrides the remembered initial folder when launching. `.ocut` files contain edit instructions; saving one elsewhere does not relocate its media.

Build an unpacked app or an installer for the current operating system:

```sh
npm run package:electron
npm run dist:electron
```

Output is in `release/gpu/` (Windows: `win-unpacked/OpenCutStudio.exe` and an NSIS installer; macOS: DMG; Linux x64: `linux-unpacked/opencutstudio` and an AppImage). Release signing credentials are not configured. Build and test on each target operating system before distributing.

```sh
npm run test:electron
```

Desktop tests launch Electron from a separate working directory, import and preview images and H.264/AAC video, verify playback, save/reopen a project, export/download an MP4, and verify clean shutdown and restoration. They also check the complete sample project on first launch, including bundled media. To run the same tests against an unpacked app, set `ELECTRON_TEST_EXECUTABLE` to its absolute executable path and run `npx playwright test` after packaging.

## Run

Requires **Node.js 22.12+** and **FFmpeg with ffprobe** on your PATH. FFmpeg is already available on the computer where this project was built.

```sh
npm install
npm run dev
```

Open **http://127.0.0.1:5173**. The backend and MCP server run on **http://127.0.0.1:4318**. First launch creates a 16-second sample project from the bundled images and a synthesized soundtrack. Subsequent launches restore your saved work. Use **File → New project** to start an empty timeline.

For the production version:

```sh
npm run build
npm start
```

Then open **http://127.0.0.1:4318**. Both servers bind to loopback.

## Edit

- **Media:** import videos, images, and audio, or drop files anywhere in the editor window to add them to the library. A drop overlay appears while dragging files, and the media library opens after a drop. Imports stream to disk with no file-size cap and support up to 20 files per batch. Allow enough free disk space for managed originals and cached previews. Desktop Import uses a native picker and copies each selected source once. Browser uploads and file drops stream into project temporary storage and move into managed media without a second copy. Successful probing registers media immediately; a separate cancellable, retryable job prepares thumbnails, full-recording waveforms and browser-compatible previews. Preparation failures retain the imported original. TS, MTS, M2TS, MXF, MPEG, WMV, OGV, BMP and TIFF are supported when FFmpeg can probe and decode them. Double-click media or click its `+` button to add it at the playhead. Drag it to a compatible track to place it directly.
- **Timeline:** drag clips to rearrange them or move between compatible tracks. Drag their edges to trim. Videos with audio show a waveform below their thumbnails; flat sections indicate silence. Audio clips use the same source-aligned waveform, including after trimming, splitting, or speed changes. Waveforms show source levels even when clips are muted. Existing recordings gain detailed waveforms through background preparation; loading or unavailable audio is labeled instead of showing invented peaks. Click the trash bin in an empty gap to close that gap and shift following clips on that track left; Undo restores the original timing. Locked tracks cannot close gaps. Toggle snapping with the magnet button, zoom or fit the timeline, and use the track `+` menu for additional tracks. Overlapping clips use separate lanes so each can be selected. Higher tracks render above lower tracks; later overlapping clips render above earlier clips on the same track.
- **Clip editing:** split at the playhead, duplicate, delete, or adjust timing in the inspector. In Basic, choose **Playback speed** (0.25–4×) for video or audio. Speed preserves the source segment and changes the clip length; following clips stay in place. Preview and local CPU/NVIDIA export preserve audio pitch. Locked tracks reject edits. Muting a track excludes it from playback and export.
- **Preview:** play/pause, scrub by clicking or dragging the ruler, step by one frame, mute monitor audio, use original/optimized media, or open fullscreen.
- **Decibel meter:** the live stereo meter below the preview shows sample peaks and RMS in dBFS from the combined playback output. It follows volume adjustments, fades, overlapping clips, and mute controls. Maximum peaks and the red **CLIP** indicator stay visible until **Reset peaks** or a project change. The scale runs from -60 to 0 dBFS; positive numeric readings show overload. This is a digital level meter, separate from the offline LUFS/true-peak analysis under Audio levels.
- **Audio levels:** click **Audio levels** above the preview, then **Analyze timeline** to measure whole-timeline loudness (LUFS), true peaks (dBTP), loudness range (LU), and each audible clip. Analysis uses originals with current trims, speeds, volumes, fades, overlaps, and mutes, before the export limiter. Compare clips, set a target, and use **Match target** for undoable volume adjustments. Gain respects a -1 dBTP clip ceiling and the 200% volume limit; overlapping clips can still overload the mix. Changed measurements are marked for reanalysis. Click a clip name to locate it on the timeline. Analysis runs in the background and can be cancelled; silence or insufficient audio shows “—”.
- **Inspector:** adjust position, scale, rotation, crop, brightness, contrast, and saturation. In Color, choose Original, Black and white, Vivid, Soft, or Dramatic; each preset is undoable and uses the same adjustments in preview and export. Audio controls include volume, mute, fades, and audio detachment. Volume changes are audible while dragging or using the keyboard, including boosts above 100% up to 200%; releasing the control saves one undoable edit. Title controls include text, font, size, color, position, and timing.
- **Canvas:** choose Widescreen (16:9), Portrait (9:16), Square (1:1), Cinematic (21:9), Social (4:5), Vertical (2:3), or Classic (4:3) beside the preview. Alt/Option+R focuses the selector. New projects match the first visual clip placed on the timeline; a manual choice disables further matching. Changes are saved and undoable, and existing clips retain their edits. Settings also provides canvas controls. See [aspect-ratio details](docs/clipchamp-investigation/ASPECT-RATIO.md).
- **Transitions:** select a clip and choose a cut, fade from black at the beginning, fade to black at the end, or cross dissolve. Beginning and end styles and durations can be adjusted independently in the inspector. A cross dissolve fades in the incoming clip: overlap it with the preceding clip for the desired blend.
- **Timeline tools:** Split, Duplicate, and Delete act on the selected clip, or the topmost clip under the playhead when nothing is selected. The pointer button selects that clip for the inspector. Keyboard shortcuts use the same target. Split requires the playhead inside the clip; locked tracks cannot be edited. Disabled tools explain why in their tooltip. Undo and Redo become available as you edit and undo.
- **Panels:** drag the library divider and timeline divider to resize them. Hide the library or inspector using their header buttons. Use View to switch between editing and a wider preview. Fullscreen preview keeps the transport and timeline available; click the same fullscreen button again or press Escape to exit. Scroll vertically through tracks, or use Shift + wheel to scroll along the timeline. With no vertical track overflow, the wheel scrolls along the timeline directly.
- **Save/open:** File → Save downloads an `.ocut` project file. File → Open saved project file loads the exact timeline in the selected file. In the desktop app, a file beside a project's autosave and catalog automatically opens that workspace and resolves its media there; a file saved elsewhere uses the active workspace's media. Opening a saved timeline preserves the previous autosave in a `recovery-before-open-*.json` file and keeps it available through Undo. File → Open project shows saved project folders and loads their latest autosave, which can differ from a named `.ocut` snapshot. The project chooser explains this distinction, and opening reports the source and clip count. Every edit is atomically autosaved on the backend, along with recent undo/redo history. An unclean exit is detected on the next startup and the project is restored with a recovery notice. Switching project folders saves the outgoing project and loads the selected project's own history.
- **Export:** choose MP4 compatibility (H.264/AAC), MP4 smaller files (HEVC/AAC), WebM (VP9/Opus), MOV editing master (ProRes 422/PCM), or WAV audio only (PCM). Video supports project size, 4K, 1080p, 720p and 480p with exact output dimensions shown before export. Landscape, portrait and square projects fit the corresponding output bounds. Frame rates remain 24/25/30/60 fps; MOV and WAV use fixed quality settings. Originals are composited with titles, transformations, transitions and mixed audio. Encoder initialization and muxing are checked before rendering; the finished file is probed and fully decoded before publication. Export uses a snapshot, so later edits do not affect the running job. View progress, cancel, or download from the export dialog/background jobs list. MP4 compatibility includes Standard, Teams, constant-quality, and custom bitrate controls and requests H.264 Main with at most five seconds between keyframes and stereo AAC at 48 kHz/192 kbps when audio is present. See [native encoding details](docs/clipchamp-investigation/ENCODING.md).

Keyboard shortcuts are available through the keyboard button or `?`: Space to play; arrows to step; Shift + arrows to jump ten frames; S to split; Delete to remove; Ctrl/Cmd+D to duplicate; Ctrl/Cmd+Z to undo; Ctrl/Cmd+Shift+Z to redo; Ctrl/Cmd+S/O/I to save/open/import; N to toggle snapping; Home/End to jump to the beginning/end.

## Record gameplay or a feature walkthrough

In an open project, select **Record** in the top bar. Choose **Entire desktop** for gameplay or **OpenCutStudio window** for an editor walkthrough. Pick 30 or 60 fps and a time limit. Select **Start recording** and approve the desktop prompt. The timer in the top bar doubles as the stop button. Stop manually or let the timer expire. The new H.264 MP4 appears in the media library. Double-click it to add it at the playhead.

- Capture uses FFmpeg on Windows (`gdigrab`, with `hwnd` support for the editor window) and Linux X11 (`x11grab`). Wayland and macOS capture are unavailable. The editor-window option requires the desktop app. Keep the window visible at a fixed size. For games, use a windowed or borderless mode if exclusive fullscreen produces a blank video.
- The desktop source can include every display, other apps and notifications. Close sensitive windows first. Capture runs on the machine hosting the editor. The recording goes to the active project, which stays open until the take is saved. Leave space for the video and use 30 fps if gameplay slows down.
- Audio is off by default. On Linux, enable **Record audio** for system playback through PulseAudio or PipeWire's PulseAudio service. Set `VIDEO_EDITOR_AUDIO_INPUT` before launch to choose a specific PulseAudio source. On Windows, set it to the exact DirectShow audio input name, such as a system mix device listed by `ffmpeg -list_devices true -f dshow -i dummy`. An input can be a microphone. Check the label before enabling audio.

### CLI and MCP

The CLI uses the same authenticated MCP tools as assistants. Launch the editor first. For the desktop app, set `VIDEO_EDITOR_MCP_URL` and `VIDEO_EDITOR_MCP_TOKEN` in the CLI environment from **Connect assistant**. The standalone server defaults to `http://127.0.0.1:4318/mcp` and the token in the workspace's `connection-token` file. Keep tokens out of scripts and recordings.

```sh
# Record a timed editor demo, wait for completion and save a second copy.
npm run record -- --source editor --seconds 15 --output walkthrough.mp4

# Start a desktop capture for gameplay and stop it from another terminal.
npm run record -- start --fps 60 --seconds 900 --audio
npm run record -- status
npm run record -- stop --output gameplay.mp4
```

Omit `--audio` for video only. The optional output copy never replaces an existing file. Use `node scripts/record.mjs` directly for JSON output without npm banners. Run `npm run record -- --help` for all flags.

- `get_recording_status` returns availability, capture state, the configured audio input and the latest result.
- `start_recording` accepts `source` (`desktop` or `editor` for video, `microphone` or `system` for audio only), `fps` (30 or 60), `seconds` (1–21600) and `audio` (boolean). Defaults are desktop, 30 fps, one hour and no audio. Wait for `recording` before starting the action.
- `stop_recording` accepts the optional recording `id` from start to guard against stopping a different take. It returns the saved `file` and `mediaId`. Timed takes report these through status when `saved`. Use the ID with `edit_project` to add the clip.

The desktop app asks for local approval for each take. The standalone server disables capture by default. For trusted unattended automation only, start the app or server with `VIDEO_EDITOR_ALLOW_RECORDING=1`. This lets local editor clients capture the screen and system playback without a prompt. Closing a browser tab does not stop the server's capture. Use an isolated display and a short time limit for automated demos.

On Linux, run the real capture regression on a disposable display with `VIDEO_EDITOR_TEST_CAPTURE=1 xvfb-run -a -s "-screen 0 1440x960x24" npm run test:electron -- tests/electron/recording.spec.ts`.

## Record and edit audio

Open **Audio → Record audio** to record a voice-over, or choose **Record → System playback** to capture game sound. Both modes record audio only. Check the input label, set the time limit and approve the prompt. Click the timer to stop early. The library receives a 48 kHz PCM WAV, mono for microphone and stereo for system playback.

- Linux uses the default PulseAudio input and default playback monitor. PipeWire with PulseAudio compatibility also works. Audio-only capture works without X11.
- On Windows the app looks for a DirectShow device named Microphone or Mic. To override it, set `VIDEO_EDITOR_MICROPHONE_INPUT` before launch. System playback requires an available loopback device such as Stereo Mix. Set `VIDEO_EDITOR_AUDIO_INPUT` to its exact name. List devices with `ffmpeg -list_devices true -f dshow -i dummy`. Both input variables also accept PulseAudio source names on Linux.
- For unattended automation, `VIDEO_EDITOR_ALLOW_MICROPHONE=1` enables the microphone source. `VIDEO_EDITOR_ALLOW_RECORDING=1` enables system playback and screen sources. Each setting allows local clients to capture the corresponding configured inputs without further confirmation. Use only in trusted environments and check the routing of any custom inputs.

Click the pencil on an audio item or a video with sound. Drag the waveform edges or enter start and end times. Adjust gain, speed, stereo balance, fades and noise reduction. **Original** and **Edited** play up to the first 30 seconds of the selection before encoding. **Save a copy** creates a separate WAV, MP3 or FLAC in the audio library. Existing clips stay unchanged. Double-click the new item to add it at the playhead. To download the edited file, open Background jobs and click the download icon on the completed edit.

Use the same connection settings as the recording CLI. The optional output path must be unused.

```sh
npm run record -- --source microphone --seconds 15 --output voice.wav
npm run record -- --source system --seconds 30 --output game.wav
npm run audio -- --id MEDIA_ID --start 1 --end 12 --gain-db=-3 --fade-in 0.2 --fade-out 0.5 --noise-reduction --output voice.mp3
```

For MCP, call `start_recording` with `source` set to `microphone` or `system`. Use the saved `mediaId` with `edit_audio`. Optional parameters are `start` and `end` in source seconds, `gainDb` (−60 to +24), `speed` (0.25–4× with pitch preserved), `pan` (−1 left to +1 right), `fadeIn` and `fadeOut` in output seconds, `noiseReduction` and `format` (`wav`, `mp3` or `flac`). Poll `get_job` with the returned job ID. The completed job has the new media ID in `result` and file path in `savedTo`. The audio CLI waits for this job automatically.

## Screenshots and photo editing

Click the **camera** next to Record. Choose **Timeline** to save the visible layers and titles at the playhead at project resolution, without any editor controls. For an on-screen capture, choose **OpenCutStudio window** or **Entire desktop**. You can set a delay to switch windows. These two sources use the same permissions and platform support as recording. A timeline frame works without desktop capture permission.

Each screenshot becomes a PNG in the current media library and opens in **Edit photo**. To edit an existing image, import it and click the pencil on its thumbnail. For a still from a video, put the clip on the timeline and capture the frame you want.

- Click **Crop**, drag across the original, then click **Apply crop**. Choose **Clear crop** and apply to remove the crop.
- Rotate in 90° steps, mirror horizontally or vertically, and adjust brightness, contrast and saturation. Use **Show original**, **Undo edit**, **Redo edit** or **Reset all** to review changes.
- Enter an optional output width in pixels to resize proportionally. Choose PNG or WebP for transparency. JPEG uses a white background. Images are limited to 64 megapixels and output dimensions to 16,384 pixels per side.
- **Save a copy** adds a new still without changing the original or its timeline clips. **Save and download** also saves a copy outside the project. Closing the editor discards pending adjustments. The captured PNG remains available.

Use the same connection settings as the recording CLI. Each command prints the new media ID and managed file location. An optional output path creates a separate copy and must be unused.

```sh
npm run screenshot -- --source timeline --time 7.5 --output frame.png
npm run screenshot -- --source editor --output editor.png
npm run screenshot -- --source desktop --delay 3 --output gameplay.png
npm run photo -- --id MEDIA_ID --crop 0,0,800,600 --rotate 90 --width 480 --contrast 10 --saturation 15 --output edited.webp
```

For MCP, call `take_screenshot` with `source` and either `time` (timeline seconds, default 0) or `delay` (screen capture, 0–10 seconds). Call `edit_photo` with the returned `mediaId` or an existing still ID from `get_editor_context`. Both tools return `mediaId`, `file` and `media`. Only active project images are accepted.

Optional edits include `crop` with `left`, `top`, `width` and `height` in upright source pixels, `flipX` and `flipY` before clockwise `rotate` (0, 90, 180 or 270), `brightness`, `contrast` and `saturation` (−100 to 100, default 0), final `width`, and `format` (`png`, `jpeg` or `webp`). Use `npm run photo -- --help` for CLI spelling.

## MCP connection

Click **Connect assistant** for the URL, bearer token, approved locations, and a copyable configuration. The endpoint is **Streamable HTTP**, authenticated on every request. A fresh server/transport handles each request; all clients share the current backend editor state.

Configure your MCP client with `http://127.0.0.1:4318/mcp` and the `Authorization: Bearer <token>` HTTP header. Client configuration formats differ; this is a common JSON shape:

```json
{
  "mcpServers": {
    "opencutstudio": {
      "type": "http",
      "url": "http://127.0.0.1:4318/mcp",
      "headers": { "Authorization": "Bearer <token from editor>" }
    }
  }
}
```

The `opencutstudio://project` resource and `get_editor_context` tool expose the currently open editor. For separate videos, use `list_projects`, then `get_project_context` with the returned workspace ID, and `edit_saved_project` with that same ID and `expectedRevision` from the context. These project-specific edits preserve separate histories and do not switch the visible editor. A stale revision is rejected so competing assistants cannot silently replace newer edits. The library refreshes background changes every four seconds. Imports and exports still use the open editor. A connected client is shown in the UI for two minutes after its last authenticated request.

| Tool                      | Action                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `get_editor_context`      | Read active project and approved import roots                                                                          |
| `list_projects`           | List registered video workspaces and their IDs                                                                         |
| `get_project_context`     | Read one registered workspace by ID without switching the editor                                                       |
| `edit_saved_project`      | Edit one workspace by ID with a revision check; retains its undo history                                               |
| `edit_project`            | Shared operation engine: arrange, trim, split, duplicate, delete, detach, tracks, settings, rename, selection          |
| `update_clip`             | Visual, audio, text, timing and transition properties                                                                  |
| `measure_audio`           | Queue whole-timeline and per-clip LUFS, true-peak and loudness-range measurements; read `audioAnalysis` with `get_job` |
| `match_audio_level`       | Match a measured clip to a target LUFS with an undoable, peak-limited volume adjustment; rejects stale results         |
| `import_media`            | Queue an import from an approved local folder                                                                          |
| `add_text`                | Add an editable title                                                                                                  |
| `undo`, `redo`            | Reverse UI or MCP edits                                                                                                |
| `save_project`            | Save autosave plus a uniquely named local project file                                                                 |
| `start_export`            | Queue a validated MP4, HEVC MP4, WebM, MOV or WAV from the current project snapshot                                    |
| `retry_media_preparation` | Retry optional caches for imported media                                                                               |
| `get_job`, `cancel_job`   | Inspect or cancel background work                                                                                      |

Example `edit_project` arguments:

```json
{
  "operation": {
    "type": "updateClip",
    "clipId": "<clip ID from context>",
    "patch": { "start": 3, "duration": 4, "in": 1, "volume": 0.6 }
  }
}
```

Imports are restricted to canonical files under approved directories, including checks against symlink escapes. By default only the managed media folder is approved for MCP imports; the UI can import files you explicitly select. Set `VIDEO_EDITOR_ALLOWED_MEDIA_DIRS` before startup to approve additional directories (semicolon-separated on Windows, colon-separated on macOS/Linux).

Original source deletion is deliberately absent from both the UI and MCP tools. Clip and track deletion edits the project and can be undone. Exports remain under the app's exports directory. Reusing an export name is rejected unless `overwriteConfirmed: true` is provided following **explicit user confirmation**. Export is written to a temporary file first, so failure/cancellation does not damage an existing file.

## Configuration and storage

| Environment variable              | Default / purpose                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------- |
| `PORT`                            | `4318` backend port; update the Vite proxy if changing it during development      |
| `VIDEO_EDITOR_DATA_DIR`           | `.data` persistent local storage                                                  |
| `VIDEO_EDITOR_ACCELERATION`       | `auto` prefers NVIDIA; `cpu` forces software media processing; change in Settings |
| `VIDEO_EDITOR_NVIDIA_DEVICE`      | NVIDIA device index (default `0`); selectable in Settings                         |
| `FFMPEG_PATH`, `FFPROBE_PATH`     | `ffmpeg`, `ffprobe` executables                                                   |
| `VIDEO_EDITOR_MCP_TOKEN`          | Generated random token, stored locally in `.data/connection-token`                |
| `VIDEO_EDITOR_ALLOWED_MEDIA_DIRS` | Additional approved MCP media directories                                         |
| `VIDEO_EDITOR_NO_DEMO`            | Set `1` to skip sample creation                                                   |

`.data/` contains the autosave, media catalog, imported sources, cached previews, connection token, and exports; it is ignored by Git. Back up this directory to preserve the entire media library. `.ocut` files contain project data and local asset identifiers, **not embedded media**: reopen them on the same installation or together with a backup of `.data/`. Missing media is reported instead of silently discarded. Undo history retains up to 60 actions in memory and 30 across restarts.

This is a local editor with multiple saved projects and one visible editing workspace. Project-specific MCP tools can edit other registered timelines in the background. Browser previews use HTML media playback and SVG color filters; extremely demanding compositions can require optimized previews. Color conversion and font rendering can differ slightly between the browser and FFmpeg output. Browser playback support for unusual codecs is handled by an H.264 proxy; the backend needs FFmpeg built with `libx264`, AAC, and the relevant source decoders. GIF imports are treated as still images. Waveforms cover the complete recording with bounded memory. Job history is session-local; interrupted preview preparation resumes from the media catalog after a crash or reopening the workspace. Imports have a lightweight lane; one heavy job runs at a time. Exports interrupt and requeue preview preparation. On supported NVIDIA GPUs, video processing uses NVDEC decoding, CUDA scaling and compositing, and NVENC H.264 or HEVC encoding. CPU filters preserve crop, timing, color, rotation, titles, fades, and audio; transparent still images retain software scaling. Real hardware checks run at startup. Source metadata and a bounded runtime decode check select decoding separately from filters and encoding. CUDA inputs reserve 16 extra hardware frames. Failures disable only the affected stage for the current job; later jobs retain hardware eligibility. GPU output that stops advancing for 30 seconds triggers a bounded stage fallback. Cancellation waits for child-process termination before deleting partial files. Actual decode, effects and encode paths appear separately in job status. CPU use is expected for these effects and audio. Desktop graphics diagnostics show Chromium acceleration separately. Restart after a driver change to recheck hardware. Run `npx tsx scripts/benchmark-gpu.ts` for a temporary-storage 20-second 1080p/60 CPU-versus-GPU benchmark with NVIDIA utilization samples. Set `VIDEO_EDITOR_ACCELERATION=cpu` to force the original CPU pipeline for comparison.

## Verify

```sh
npm test
npm run build
```

Tests cover source-boundary validation, immutable edits, splitting, incompatible/locked tracks, detach/duplicate/delete, schema validation, fade/timecode behavior, real media import, waveforms, SDK MCP connection and edits, shared undo/redo, autosave, project reopening, rendered MP4/audio properties, rejected overwrite, cancellation, authentication, cross-origin rejection, and approved folder boundaries. Integration tests create a separate temporary project and server on port 4329 and require FFmpeg.

Run `npx tsx scripts/test-gpu-video.ts "C:\path\video.mp4"` to test a real recording with full import/proxy generation, NVIDIA utilization, CPU/GPU comparisons of every consecutive frame, frame counts and timestamps, matching audio, and a saved 30-second sample plus report under `release/gpu-video-validation/`. Failed runs replace the success report with failure details. This uses temporary storage and leaves the original video and active project unchanged.

Run `npm run test:large-import` to verify an actual streamed upload above 2 GiB, media processing, and playback range requests. This separate regression check requires FFmpeg and about 5 GiB of free temporary disk space; its files are removed afterward.

## Structure

`shared/model.ts` defines the validated project model and editing operations. `server/store.ts` owns history and persistence. `server/process.ts` handles asynchronous FFmpeg jobs and composition. `server/mcp.ts` exposes the same operations to MCP clients. `src/` contains the editor, layered preview, timeline, inspector, and styles. `shared/export.ts` owns presets, validation, dimensions and format quality settings for REST, MCP and the UI. The frontend receives updates through Server-Sent Events so MCP and UI edits stay synchronized.

MCP implementation follows the [official TypeScript SDK server documentation](https://ts.sdk.modelcontextprotocol.io/server).

Sample photos are bundled from Unsplash: [shoreline](https://images.unsplash.com/photo-1507525428034-b723cf961d3e), [ocean](https://images.unsplash.com/photo-1518837695005-2083093ee35b), and [forest](https://images.unsplash.com/photo-1473448912268-2022ce9509d8). The sample soundtrack is synthesized locally. The interface uses system fonts and does not request Google Fonts. The desktop editor blocks session requests outside its own local backend and denies external navigation and popups.
