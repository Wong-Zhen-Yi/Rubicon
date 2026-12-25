# Native decode and export settings

OpenCutStudio applies the settings from the 14 October 2026 Clipchamp decode/encode report to its existing native FFmpeg pipeline. Preview remains browser media-element playback; offline decoding, timeline composition, encoding and MP4 muxing remain native FFmpeg. The software encoder remains libx264 and the hardware encoder remains h264_nvenc. Clipchamp's proprietary worker glue, WASM build and feature flags are not dependencies.

## Export controls

The dialog, HTTP `/api/export` and MCP `start_export` share the same validated options:

- `bitratePreset`: `standard` (default), `teams`, or `quality`.
- `videoBitrate`: optional integer bits/second, 100,000–200,000,000. Overrides any preset, including quality mode. The dialog accepts Mbps.
- Existing resolution, FPS and quality options remain available. In bitrate modes, quality selects encoder effort/preset; in constant-quality mode it also sets CRF/CQ.

Standard bitrate uses `round(20,000,000 / 62,208,000 × outputWidth × outputHeight × fps)`. Teams uses a 2,500,000 base. Standard 1080p30 targets 20 Mbps; 720p30 targets 8.89 Mbps. Dimensions follow the project aspect-ratio table, truncate calculated values to even pixels, and preserve the documented 480p/4K exceptions (see [aspect ratios](ASPECT-RATIO.md)). Targets are variable average bitrates, not guaranteed output sizes. Explicit bitrate control removes conflicting CRF/CQ options. `quality` restores the previous constant-quality rate control.

Both encoders request H.264 Main, YUV420p, an automatically selected level, and a maximum GOP of five seconds (`fps × 5`). Scene changes may introduce earlier keyframes. Audio, when present, exports as stereo AAC at 48 kHz and 192 kbps. MP4 uses faststart. Silent timelines remain video-only.

## Operational capability checks

Startup retains the real NVIDIA encoding, CUDA filtering, thumbnail and decode checks. Each distinct export encoding configuration additionally runs a 30-frame test at the requested output size/FPS, with the actual video flags, stereo AAC and MP4 muxer. This runs before timeline composition, times out after ten seconds, observes cancellation, and removes its temporary file on success or failure. Only successful checks are cached in memory, keyed by executable, dimensions, FPS and encoder arguments.

Hardware-specific failures follow the existing bounded stage fallback: healthy decoding, filtering and encoding stages remain enabled when possible. Disk, input and cancellation failures propagate. A software encoder failure propagates rather than claiming an unavailable fallback. A successful synthetic probe cannot guarantee every source or later device state; real timeline errors still use the same fallback handling. Per-job status reports the native processing stages selected by the app.

This implements the agreed native-FFmpeg scope, not a Mediabunny/WebCodecs backend. The report's Main profile and five-second recorder GOP are requested settings; they do not imply identical output to Clipchamp.

FFmpeg option reference: [libx264 codec options](https://ffmpeg.org/ffmpeg-codecs.html#libx264_002c-libx264rgb).

## Verification

`tests/export-encoding.test.ts` verifies scaling, overrides, schema bounds, conflicting rate-control removal, probe caching/cancellation/cleanup, and real native output profile, pixel format, dimensions, GOP spacing and audio format. The existing acceleration suite compares real NVIDIA and CPU exports across effects, portrait, trimming and sustained playback. The Electron export workflow checks the new controls and custom bitrate validation.
