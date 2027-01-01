# Rubicon

Rubicon is a private media server for movies and TV. Add folders from the computer running Rubicon, then watch from its desktop window or a browser on your private network.

## Install and open

Install Node.js 24 or later and FFmpeg with ffprobe. Put ffmpeg and ffprobe on your PATH, or place the executables in [bin/](bin/). For the desktop app, install Electron once and launch Rubicon.

```sh
npm run desktop:install
npm run desktop
```

On Windows you can also use `start.cmd`. On macOS and Linux use `./start.sh`. The desktop launcher opens a Rubicon window. If Electron cannot start, the launcher reports an error.

To run just the server, use `npm start` and open `http://127.0.0.1:8421` on the server computer. Use `npm start -- --help` to see server options. `RUBICON_VIDEO_PORT`, `RUBICON_VIDEO_HOST`, and `RUBICON_VIDEO_DATA_DIR` also work for the desktop launch.

Rubicon starts with an empty catalog and uses a fresh data folder called `Rubicon Video` on Windows and macOS or `rubicon-video` on Linux. The rebuilt catalog uses its own database.

## Automatic updates

Official Git checkouts on the Main branch with no local source changes fetch updates when Rubicon is running. Rubicon restarts the server when playback is idle and refreshes its desktop window. The existing Windows tray and background services can open the new release. On those launchers Rubicon keeps the original server address, while the standalone rebuild defaults to port 8421. The catalog and device pairings start fresh.

Open **Pair a phone** inside the Rubicon window to generate a link.

## Add movies and TV

Open **Settings** on the server computer. Choose a library type, enter a name, and select a folder. Use **Add and scan** to index its videos. Use **Scan** after adding or moving files. Rescanning an unavailable folder preserves the catalog, and clearing an empty result requires confirmation.

Typical folder layouts look like this.

```text
Movies/
  The Long Orbit (2001)/
    The Long Orbit.mp4
    The Long Orbit.en.srt
    poster.jpg
TV/
  Signal Station (2002)/
    Season 1/
      S01E01 - First Contact.mkv
      S01E02 - Return.mp4
```

Rubicon uses local images if it finds them and can generate a thumbnail from the video. It plays compatible MP4 files directly, repackages compatible streams for HLS, and uses FFmpeg to convert other video or audio when needed. The player supports audio selection, text subtitles, seeking, and shared watch progress. Folder locks use a six-digit PIN and hide catalog entries, images, and streams until unlocked on that device.

## Pair a phone

1. Open Rubicon on the server computer and choose **Pair a phone**.
2. Choose the home network or Tailscale address for the phone. Scan the QR code or copy and open the link in Safari.
3. Name the phone and choose **Pair device**. The link works once and expires after 10 minutes.

Create another link for a second phone or address. Browsers keep sign-ins per address, so a phone that switches from a home-network address to a Tailscale address will need a link for that address. Use **Settings → Paired devices** on the server to remove access.

Use Rubicon on a private network. See [Security](SECURITY.md).

## Develop with synthetic media

```sh
npm run fixture -- --seed
npm run check
npm run typecheck
npm test
```

The fixture uses a fresh temporary catalog and a random port. Add `--lan` after `--seed` when you need a phone on your private network to reach the fixture. The acceptance check opens a fresh pairing link, loads a title thumbnail, plays an MP4, and plays a converted TV episode. For a physical iPhone release check, repeat this on your home network and over Tailscale.
