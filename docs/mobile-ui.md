# Mobile UI and Electron launch spec

## Mobile web

- At 760 CSS pixels and below, keep Home, Search, Libraries, and More visible without sideways scrolling. Libraries lists the configured libraries. More opens Unlock (or Lock now while a locked folder is shown), Settings (all 9 settings tabs, including device privacy screen, subtitle appearance, and one-click automatic captions) and offers device pairing on the server computer. Mark the current destination and keep the navigation clear of display cutouts.
- Keep previous video (`<<`), back 10 seconds, play/pause, forward 10 seconds, next video (`>>`), and fullscreen in a single row at 320 CSS pixels. Put one-click Closed Captions (`CC`) and Playback options in the top bar on compact layouts (with autoplay, audio, subtitles, quality, and mute in Playback options). Give the main player controls and scrubber at least 44 CSS pixels of touch area. Position subtitles, menus, and Up Next above the playback controls.
- Photo grids keep tiles square with a 2-pixel gap at 760 CSS pixels and below, and never scroll sideways. The photo viewer fills the screen inside the safe area: swipe left or right to move, swipe down to close, double-tap to zoom, pinch to zoom, tap to show or hide the controls. Its Previous and Next buttons are hidden on phones, where swiping replaces them, and its details open as a sheet across the bottom.
- The PIN pad's six boxes fit a 320 CSS pixel screen, bring up the numeric keyboard, and take a pasted PIN.
- The 3D model viewer turns the model with one finger, moves it with two and zooms with a pinch, so it has no swipe gestures: its Previous and Next buttons sit low in the corners on phones instead. A model over 100 MB asks before loading.
- Keep Play or Resume close to the title on Home and detail pages. Use compact artwork alongside the title. On a series page, tapping the episode thumbnail or title plays or resumes that episode. The episode options disclose the details link and watched action.

## Electron launch

Launch the same web client in the existing Electron window from the `desktop` directory. Start the Rubicon server separately and pass the loopback URL explicitly for the smoke test.

```sh
npm ci
RUBICON_DATA_DIR="$rubicon_scratch_dir" npm start -- "http://127.0.0.1:$rubicon_test_port/"
```

Use an absolute scratch directory for the desktop profile and a loopback test server on a port other than 8420. Populate the test server with synthetic media only.

Confirm that Electron opens Rubicon in its own window. Select **Open library** if the welcome screen appears. At a wide window size, confirm that Home and the sidebar are visible. Resize below 760 CSS pixels and verify that Home, Libraries, and More open the same routes available in the browser. Open a synthetic title and check that Play or Resume opens the player. The Electron window's minimum width is 480 pixels, so check the 320-pixel layout in a browser viewport.
