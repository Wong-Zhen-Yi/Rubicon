# Desktop-only features

Features in Rubicon that work on desktop (or the local server computer) and are not available on mobile.

1. **Mini player** (`web/player.js`, `web/app.js`, `web/styles.css`)
   - Minimizing playback into a floating bottom-right player while browsing libraries, search, and settings (`Mini player` button or `i` shortcut). Disabled on mobile viewports (`<= 760px`) and touch devices (`(hover: none) and (pointer: coarse)`).

2. **Drag-and-drop library folders** (`desktop/preload.cjs`, `web/settings.js`)
   - Dropping folders from the OS file manager into the Add/Edit Library dialog (`window.rubiconFolderDrop`). Available only in the desktop Electron app connected to the local server.

3. **Pairing new devices** (`web/app.js`, `web/settings.js`, `web/pair.js`)
   - Opening the **Pair a device** dialog (QR code, 8-character code, and permanent pairing link) is restricted to the local computer running the server (`state.me.local`).

4. **Changing server executable paths & local model endpoints** (`web/settings.js`, `src/api.ts`)
   - Editing custom `ffmpeg`, `ffprobe`, `whisper-cli`, and GGML model file paths, as well as the local model endpoint URL (`Ollama` or OpenAI-compatible `/v1`) and translation model name, is restricted to the local server computer for security.
   - Any device (including mobile) can activate or turn off automatic closed captions in one click, toggle English titles, trigger title translation, toggle show folder organization, and toggle the privacy screen on open.

5. **Desktop player controls and keyboard shortcuts** (`web/player.js`, `web/styles.css`)
   - Inline volume slider, playback mode label (`Direct play` / `Converting…` while preparing, then `Converted…` / `Repackaged`), hover seek-time preview, double-click fullscreen, shelf Previous/Next arrow buttons (hidden on `@media (hover: none)`), and keyboard shortcuts (`Space`/`k`, `j`/`l`/arrows, `f`, `m`, `c`, `n`/`p`, `i`, `Escape`).

6. **Desktop app window and system tray** (`desktop/main.js`, `tray/`)
   - Native Electron window launcher and Windows system tray integration.
