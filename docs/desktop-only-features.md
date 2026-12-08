# Desktop-only features

Features in Rubicon that work on desktop (or the local server computer) and are not available on mobile.

1. **Mini player** (`web/player.js`, `web/app.js`, `web/styles.css`)
   - Minimizing playback into a floating bottom-right player while browsing libraries, search, and settings (`Mini player` button or `i` shortcut). Disabled on mobile viewports (`<= 760px`) and touch devices (`(hover: none) and (pointer: coarse)`).

2. **Drag-and-drop library folders** (`desktop/preload.cjs`, `web/settings.js`)
   - Dropping folders from the OS file manager into the Add/Edit Library dialog (`window.rubiconFolderDrop`). Available only in the desktop Electron app connected to the local server.

3. **Pairing new devices** (`web/app.js`, `web/settings.js`, `web/pair.js`)
   - Opening the **Pair a device** dialog (QR code, 8-character code, and permanent pairing link) is restricted to the local computer running the server (`state.me.local`).

4. **Privacy splash screen toggle** (`web/app.js`, `web/settings.js`)
   - **Settings → Devices → Show the privacy screen when Rubicon opens** is desktop-only. Touch devices show the splash screen once after pairing and show **Add to Home Screen** instructions instead.

5. **Changing `ffmpeg` / `ffprobe` paths** (`web/settings.js`, `src/api.ts`)
   - Editing the `ffmpeg` and `ffprobe` executable paths under **Settings → Server** is restricted to the local server computer.
   - The same goes for the **Ollama address** and **Translation model** under **Settings → Server → English titles**. Any device can press **Translate** or switch English titles on and off.

6. **Desktop player controls and keyboard shortcuts** (`web/player.js`, `web/styles.css`)
   - Inline volume slider, playback mode label (`Direct play` / `Converting…` while preparing, then `Converted…` / `Repackaged`), hover seek-time preview, double-click fullscreen, shelf Previous/Next arrow buttons (hidden on `@media (hover: none)`), and keyboard shortcuts (`Space`/`k`, `j`/`l`/arrows, `f`, `m`, `n`/`p`, `i`, `Escape`).

7. **Desktop app window and system tray** (`desktop/main.js`, `tray/`)
   - Native Electron window launcher and Windows system tray integration.
