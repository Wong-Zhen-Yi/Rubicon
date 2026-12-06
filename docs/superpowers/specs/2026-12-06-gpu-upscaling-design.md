# GPU upscaling to 1080p (design)

Size: a small change. Short design.

## Intent

Videos below 1080p look soft on phones and other devices. When the household turns it on, the server upscales them to 1080p on its graphics card before streaming, so every paired device (iPhone Safari included) gets a sharper picture without doing any extra work itself.

## Goals

- Sources under 1080p are upscaled to 1080p with libplacebo on the GPU.
- Sources at 1080p or above are never upscaled.
- An "Upscale to 1080p" toggle on the details page, next to Play, so the choice is made before watching. Flipping it changes the household setting: it sticks for later videos and for every device.
- The same setting also appears in Settings → Server, next to "Show titles in English". Both controls edit the one `upscale` value.
- Settings → Server → Status shows whether upscaling can run on this server, and why not when it can't.
- Works for every client, because the result is an ordinary H.264 stream: native HLS on iPhone/iPad, MSE HLS elsewhere, progressive MP4.

## Non-goals

- No CPU fallback (lanczos/zscale). If libplacebo can't run, playback behaves exactly as it does today.
- No AI super-resolution, and no converting files ahead of time.
- No per-device or per-video setting.
- No upscaling above 1080p.

## Anti-goals

- Playback must never break because of this feature. If the libplacebo probe fails, or ffmpeg fails at runtime with upscaling on, the video still plays, without upscaling.
- No library data in logs, status text or errors (AGENTS.md).

## Approaches considered

- **A. Plain lanczos resize in ffmpeg.** Runs anywhere, but it looks barely better than the client's own scaler, so it isn't worth the forced re-encode. Rejected.
- **B. libplacebo GPU upscale (chosen).** Clearly sharper on 480p/720p sources and real-time on an NVIDIA card. Needs ffmpeg built with libplacebo and a working Vulkan device. The user chose B only, with no fallback to A.
- **C. AI super-resolution (Real-ESRGAN, etc.).** Too slow for live streaming on a home server. Rejected.

## Decided

- Config gains `upscale: boolean`, validated in `src/config.ts` like `translateTitles` and saved through the existing `PUT /api/settings` (`src/api.ts:329`). Paired devices can already change settings that aren't local-only, so a phone can flip it.
- **Details-page toggle.** On the movie/video details page (`itemView`, `web/app.js:1217`), placed with the Play/Resume buttons (`web/app.js:1232`). Flipping it saves `upscale` to the server immediately and shows a toast if saving fails. It appears only when the server can upscale and the video is below 1080p (Claude's call). Series pages and episode rows (`web/app.js:1113`, `:1184`) get it next to their main Play button if it fits cleanly, also only when the episode to play is below 1080p (Claude's call).
- The details page needs to know "upscaling available" and the current value. Add both to a response the page already fetches (or a small endpoint), without exposing anything else.
- Upscale only when `upscale` is on, libplacebo is available, and the source height is below the target.
- **Target height = min(1080, the player's maxHeight)** (Claude's call). A user who picks 720p in the quality menu never gets more than 720p. If the source is already at or above the target, nothing changes.
- An upscaled item can't be direct-played or stream-copied, because the video has to be re-encoded. `MediaManager.decide()` (`src/media.ts:246`) must clear `direct` and `copyVideo` in that case, and work out `videoKbps` from the upscaled height. This is the cost the user accepted.
- Upscaling replaces the downscale-only `scale` step in `buildTranscodeArgs` (`src/ffmpeg.ts:283`). Subtitle burn-in (`overlay`) still happens before scaling.
- Status line: "Upscaling: Available" / "Not available: <reason>" (for example "ffmpeg lacks libplacebo" or "no Vulkan GPU").
- **Starts switched off** (Claude's call): it adds GPU load and slows the start of playback.

## Left to the builder

- **Availability probe.** Add something like `FFmpeg.upscaleWorks()` next to `encoderWorks()` (`src/ffmpeg.ts:93`): a one-frame lavfi test through `libplacebo`, cached by ffmpeg path. `decide()` is synchronous and must give the same answer for `/plan` and `/transcode`, so read a cached result there and never probe inside it.
- **Filter chain per encoder.** libplacebo outputs Vulkan frames. With `nvenc` (the default), `vaapi`, `qsv`, `amf`, `videotoolbox` or `none`, find a chain that gets frames to the encoder (for example `libplacebo=…:format=yuv420p` followed by a download, or hwmap where it's cheaper), and require `-init_hw_device vulkan`. Test each encoder you can. Where a combination can't work, report upscaling as unavailable for that encoder rather than failing playback.
- **Scaler settings.** Start with `upscaler=ewa_lanczossharp`. Choose sensible defaults for `downscaler` (unused here), keeping colorspace/tonemapping untouched for SDR, and keep even dimensions with the aspect ratio preserved (`w=-2:h=<target>`).
- **Runtime failure.** If an upscaled transcode exits early, retry once without upscaling, matching how other conversion fallbacks behave.
- **Tests.** Unit tests in `test/ffmpeg.test.ts` for the args (on/off, below/at/above 1080p, maxHeight cap, with burn-in) and in the media decision tests for direct and copy being turned off. No real library: use synthetic items only.
- **Docs.** README settings section, plus a line in `docs/mobile-ui.md` if relevant.
