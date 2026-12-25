# Import, GPU and export implementation validation

Validated on 23 October 2026 on the local NVIDIA GeForce RTX 5060 Ti. The implementation remains TypeScript/Electron/FFmpeg; no OpenShot source or native engine was incorporated.

## Behavior

- Browser uploads move from project temporary storage into managed media. Native picker and MCP imports copy the original once. Registration completes after probing, independently of optional preparation.
- Preview jobs prepare thumbnails, full-recording bounded-memory waveforms, and compatible video/audio/image proxies. Failures retain originals. Media cards provide cancellation and retry; queued/running preparations recover from the catalog on reopening.
- A separate ingestion lane can register media while one heavy job processes previews or exports. Exports interrupt a preview, wait for its processes to stop, and requeue it. Cache updates persist without creating timeline history entries; undo and reopening restore canonical catalog metadata.
- CUDA inputs reserve 16 extra hardware frames. Source-specific bounded decode checks and per-job stage fallbacks preserve healthy filtering/encoding and acceleration in subsequent jobs. Auto/CPU and NVIDIA device controls are in Settings; environment defaults are `VIDEO_EDITOR_ACCELERATION` and `VIDEO_EDITOR_NVIDIA_DEVICE`.
- GPU subprocesses watch advancing frame/time output, terminate after 30 seconds without advancement, and retry with the failing stage disabled. Cancellation and cleanup await process closure.
- The shared preset registry supports H.264/AAC MP4, HEVC/AAC MP4, VP9/Opus WebM, ProRes 422/PCM MOV, and PCM WAV. Native dialogs and downloads follow each extension. Exports validate originals, timeline, dimensions, encoder/mux initialization, and the completed streams and full decode before staged publication.
- New preset requests fit landscape, portrait or square bounds, including project size and 4K. Legacy requests omitting `preset` preserve the existing height-based 1080/720/480 behavior and H.264 default. Optional paired `width`/`height` override the size.

Example REST or MCP export options:

```json
{
  "preset": "webm",
  "resolution": "project",
  "fps": "30",
  "quality": "balanced",
  "name": "review"
}
```

## Checks

- Final development validation passed: 45 backend tests, 13 Electron workflows, and the separate above-2-GiB streaming import regression.
- Windows packaging passed. Three additional checks against `release/gpu/win-unpacked/OpenCutStudio.exe` passed: desktop import/export and restart, mixed native imports with all five export formats, and offline restrictions. The existing `Open OpenCutStudio.cmd` launcher uses this updated package.
- TypeScript, Vite and Electron builds.
- Backend tests cover the two-second trimmed CUDA regression, every consecutive frame, timestamps, and decoded audio against CPU output; untrimmed, effects, portrait, long-trim, sustained, and many-clip compositions also pass.
- Unsupported decoding followed by a normal GPU import retains NVIDIA acceleration. Alternate device argument propagation is exercised with a simulated device; this PC has one GPU, so a second physical device was not tested.
- Real exports inspect all five presets. All four video presets also run at portrait, square, project-size and 4K dimensions. REST and MCP use the same options and validation.
- Preview failure/retry/restart recovery, canonical metadata on undo/restart, full waveforms beyond five minutes, process stalls, cancellation termination, export priority, missing media, unwritable native destinations, and preservation of existing outputs.
- A streamed multipart MP4 above 2 GiB registers, prepares its thumbnail, serves playback byte ranges, and leaves temporary storage empty.
- Electron workflows cover native mixed MKV/TIFF imports without browser uploading, compatible preview preparation, every preset's native save-dialog filter and download extension, existing destinations, editor interactions, shutdown/restart, project isolation and offline restrictions.

The watchdog test accelerates the timeout while using a real stalled subprocess. It tests the same termination path without waiting 30 seconds per test. New saved media fields are optional; old projects continue to parse.

## Measurements

`npx tsx scripts/benchmark-gpu.ts` generated a temporary 20-second 1920 × 1080, 60 fps source, then measured separate stages:

| Stage                                                        |      Time |
| ------------------------------------------------------------ | --------: |
| Copy/probe registration; available to the editor             |     80 ms |
| All optional preview preparation                             |  1,444 ms |
| Proxy generation within preparation                          |    762 ms |
| GPU export including preflight and completed-file validation |  5,509 ms |
| CPU export including preflight and completed-file validation | 10,142 ms |

GPU export took about 46% less time in this run (1.84× throughput). No GPU stages fell back. These are generated-fixture measurements on this machine, not general performance guarantees or a measured comparison with the previous revision. Short two-second exports remained faster on CPU in regression runs because GPU setup and preflight costs dominate. Correctness checks passed independently of speed.

Benchmark sources and backend-test files use isolated temporary workspaces. Originals and the active user project are not opened or modified by these checks.
