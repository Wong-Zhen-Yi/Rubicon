# Rubicon rebuild

Label: `wayfinder:map`

## Destination

An implementable specification for a ground-up rebuild of Rubicon as a private, self-hosted alternative to Plex and Jellyfin. Define the first usable release and the later milestones needed to make Rubicon a credible replacement.

## Notes

- The first release must support iPhone Safari and desktop browsers. The reference workflow starts with a pairing link on iPhone. The user opens the library, sees thumbnails, and plays a video.
- The standard desktop launch must open Rubicon in its own Electron window without invoking the system browser. The desktop installation must provide Electron for that launch path.
- Paired devices must work on the home network and over a private network such as Tailscale.
- Launch with fresh application data. The server owner selects media folders and Rubicon scans them again.
- Follow the repository's [privacy rules](../../AGENTS.md). Verify playback, artwork, and pairing with synthetic media and isolated app data. Keep library information on the user's machine.
- The existing [server tests](../../test/server.test.ts) and [player tests](../../test/player.test.ts) ran successfully with synthetic media. They cover pairing and thumbnail responses at the HTTP layer and include a Chrome playback test. Qualifying the paired workflow on iPhone Safari remains open.

## Decisions so far

<!-- Link resolved decision tickets here. -->

## Not yet specified

- How the rebuilt server, browser client, catalog, and playback pipeline should fit together. The supported host platforms, pairing behavior, and playback requirements will inform those choices.
- Which later clients and household features matter most after the first release. The replacement milestones will determine which platform, profile, discovery, and library-management questions to investigate.
- What scale Rubicon should handle and what owners should expect of installation, upgrades, backup, and unattended operation as the app grows.

## Out of scope

- First-release access over the public internet.
- First-release support for dedicated phone and TV apps or Android browsers.
- Importing existing Rubicon settings, watch history, or device pairings.
