# Clipchamp investigation and local editor improvements

Investigated on 2026-10-14 with REA 6.4.0. Target: installed Clipchamp 4.7.10020.0 and its publicly served consumer web application. Destination: OpenVideoEditor / OpenCutStudio. Priorities: timeline, preview, local export, effects, text and audio.

OpenCutStudio already has the core Clipchamp-style workspace and local processing. This pass adds speed controls, color presets and more canvas formats, and removes its remote font dependency. It does **not** establish full Clipchamp feature or implementation parity.

## Evidence and scope

REA was used through its published CLI because this session had no connected REA MCP tools and the local REA checkout had no compiled runtime. No REA configuration or analysis-engine installations were made. Clipchamp installation files were read, not modified. No Microsoft account was signed in, no personal media was uploaded, and no existing Clipchamp project was opened.

| Evidence | Result | Coverage |
| --- | --- | --- |
| `managed-artifact.json`, `ev_35120302c8e3c2ced4393683659323af2f5e8c1da4230a222f75e56bf2ba4c24` | Clipchamp.exe is a 36,038,656-byte x64 PE with no CLI directory | Observed PE identity; no managed metadata/CIL available. This alone does not establish its original language or compiler. |
| `pe-resources.json`, `ev_1d4a44c818eb5028a9700687436b00453b4902a4014d2091e89cadb457bf3d47` | Resource tree, payload offsets and digests | Static resources; opaque payloads do not explain editing behavior. |
| `public-app-capture.json`, `ev_c185d9865fcf8c65b79a701bacc8492d7d0e15929ee2547a4872011562e0098b` | REA launched an owned headless Edge profile, navigated to app.clipchamp.com and waited eight seconds; final route `/consumer/login` | Login DOM, accessibility and network metadata; no signed-in editor interaction. Browser cleanup reported `terminated-owned-process`. |
| `javascript-evidence.json`, `ev_9cf9c7a311524c1919ffc39c09b91903edc480efcd74b6f02a40647aaada5a61` | Parsed five downloaded public JS files, 7,276,021 bytes; retained static graph and partial semantics | Main bundle exhausted the selected 2 GiB worker heap during semantic analysis. Application and semantic coverage are partial; no parse failures. Dependencies, lazy chunks, worker bodies and source maps outside the five files were not acquired. |
| `javascript-summary.json` | REA summary of the same retained static Evidence | A projection, not a second analysis or independent verification. |

Complete Evidence JSON, download identity records, inputs and the five original scripts are retained locally beside this report. They are ignored by Git; the scripts are investigation artifacts and are never imported into OpenCutStudio. Static parsing did not execute downloaded bundles. The browser capture necessarily loaded Clipchamp's public app; this is separate from OpenCutStudio's offline operation.

Installed executable SHA-256: `5eff0a98629798c44c3db7ce0a2b1f228e46cce36d2e21a61c17dc21d5907db7`.

Shell observations, separate from REA Evidence:

- `AppxManifest.xml` selects `Clipchamp/Clipchamp.exe` as a full-trust application and declares file associations and protocols. SHA-256: `f7576925625df70cbce98a9366a84bf8fd5f6fa3a97e2160e69b2c67cb56b56f`.
- `Clipchamp/appsettings.json` declares `https://app.clipchamp.com` as the consumer app URL and a SharePoint embed URL as the commercial app URL. SHA-256: `4498ec07090d3f3a8bfcdd14ef3010ba6f5acd684557b0844351f476cf099ded`.
- The package includes WebView2 libraries. `Clipchamp/Clipchamp.xml` describes shared-buffer ownership, chunked transfers and a video-upscaling/audio-muxing bridge. These are shipped documentation claims, not observed invocation. SHA-256: `a1de9a899c8aed1d09b2167205ebf440d74b99ecc6fda1aac502062a9eb608ce`.

The WebView2 files, declared app URL and runtime login page support the inference that this Windows package hosts the remotely delivered web editor with native integration. Removing shell cloud URLs cannot reconstruct the web editing engine as an offline app.

## Public bundle identity and architecture findings

All five URLs were taken from the DOM captured by REA and downloaded without credentials. They belong to `https://app.clipchamp.com/clipchamp/release-2026-10-12-01-rc00/consumer/`; the web release identity is distinct from the installed Windows package version.

| File | SHA-256 |
| --- | --- |
| `browser-guard.5b64e7c.js` | `5cef0700c1684661ca31cd5cbb89b5a847f89c9321cbbb2c273246781b04c308` |
| `static/js/runtime.9ee0ffe6.js` | `140e9a9859c54102a0df40fe354d95cc0070c9569a697b4525cc941eb5fbdd72` |
| `static/js/main.7b64d71a.js` | `a19a0bf65fccd5979ceb3d394dc6e7bfeff2c1d445b81d82018cce315dcec662` |
| `static/js/ExportDialog.5148a99a.chunk.js` | `b23a5ed9b3d05f8235a6be1cdb19907d23ea7a4852eca31c2b767ae38a72a8d4` |
| `static/js/KeyboardShortcutDialog.74053aef.chunk.js` | `fb45e24ddd7e796f0ee9e4b2833676c1f674767467fd8548000f328a1b245784` |

REA observed worker construction syntax and browser-storage access in the main bundle. For example, node `jag_node_b58615f018d5d831db1502624cc25ae7d45be25d3234a3bd3039567229116a5d` retains `new Worker(new URL(this.peppermintWorkerUrl),{type:"module"})` at main bundle line 2035, columns 634300–634361. Its resolved path remains unknown. This supports a worker-based architecture candidate, not a claim about what that worker computes or whether it ran during editing.

REA also retains service-worker registration syntax at node `jag_node_d0bb5796a4f90554be108238ea2aa1a646531c1388105ff44a9b9ffda3a6492c`, main bundle line 1132. The scenario deliberately blocked service workers, so this pass did not observe registration or establish offline service-worker behavior.

The login accessibility capture explicitly presents Microsoft, Google and email sign-in choices. The remotely loaded shell and account entry point are observed; media upload, cloud processing, telemetry contents, timeline algorithms, signed-in project persistence and export scheduling remain unknown in this capture. Endpoint-looking static strings are not treated as proof of transmitted traffic.

## Workflow comparison

Clipchamp's documented workflows include property-panel color adjustments, filters, fades, speed, text, audio and selectable aspect ratios. Sources: [Microsoft editing guide](https://support.microsoft.com/en-us/clipchamp/how-to-edit-a-video-in-clipchamp), [Microsoft feature index](https://support.microsoft.com/en-us/clipchamp/video-editing-features), [Microsoft service description](https://learn.microsoft.com/office365/servicedescriptions/windows-365-service-description/microsoft-clipchamp-service-description). These establish public product behavior, not reverse-engineered algorithms.

| Area | OpenCutStudio after this pass | Remaining gap / evidence status |
| --- | --- | --- |
| Timeline | Existing drag, edge trim, snap, split, duplicate, compatible tracks, gap removal, locks and undo; retimed clips now preserve source-time semantics | Multi-selection and batch edits absent. Clipchamp's exact snapping/ripple/overlap rules were not observed. |
| Preview | Existing layered playback, seek, frame stepping, mute, proxies and fullscreen; speed now affects playback and source seeking | No measured Clipchamp comparison for dropped frames, latency or audio synchronization. |
| Effects | Existing color/crop/rotate/fades/dissolve; five one-click color choices now feed the same preview and export parameters | Original, Black and white, Vivid, Soft and Dramatic are our own presets. They do not reproduce Clipchamp LUTs or effects such as VHS. |
| Text | Existing editable titles, fonts, colors, positioning, presets and fades; exercised in the desktop workflow test | Animated titles, richer typography and subtitle import remain absent. |
| Audio | Existing waveform, volume, mute, detach and fades; playback speed and pitch-preserving export now supported | Local noise reduction, normalization controls and transcription remain future work. |
| Canvas | Existing landscape/portrait/square plus new 4:5, 2:3 and 21:9 choices; preview ratio label now derives from dimensions | Canvas selection resizes the project; it does not automatically crop or rearrange existing content. |
| Export | Existing local original-source FFmpeg composition with CPU/NVIDIA paths, progress, cancellation and local MP4 output; speed supported in both paths | No Clipchamp encoder/quality parity measurement. |
| Offline | Removed Google Fonts; Electron denies requests outside the exact backend origin and denies external navigation/popups | Enforcement is scoped to the Electron session. Browser-hosted use and Node/FFmpeg are not an OS-wide network sandbox. |

## Implementation choices

`setClipSpeed` is a shared, undoable UI/MCP operation bounded to 0.25–4×. It preserves source span, source in-point and timeline start while changing duration. Subsequent clips remain at their existing times; speed changes can create gaps or overlaps. Video/audio clips only; locked tracks reject the operation. Legacy projects without a speed field retain 1× behavior.

Source time is owned by shared model helpers rather than separately reinterpreted in split, trim, preview and export. FFmpeg retimes timestamps and uses chained `atempo` filters for audio pitch preservation. The generic update-clip patch excludes speed to avoid ambiguous duration semantics. Color presets use existing color parameters, so there is no second rendering model or downloaded effect code.

## Validation

- Production frontend and Electron build/typecheck passed.
- Full source suite: `npm.cmd test`, **33/33 passed** (38 seconds). Full desktop suite: `node node_modules/@playwright/test/cli.js test`, **11/11 passed** (48 seconds), including import, export, saved-project reopening and restart.
- Real desktop workflow test passed: imported video, changed speed, played preview, applied and undid a monochrome preset, changed canvas, and added/edited a title.
- Real desktop offline-boundary test passed: same-origin API remains available; requests to Google Fonts and a separate loopback sentinel are blocked; the sentinel receives no requests; external navigation/popups do not open a browser.
- Real FFmpeg exports at 0.25×, 0.5×, 1.5× and 4× verified timeline duration, trimmed-source frame mapping, audible audio and retained 440 Hz pitch. CPU and RTX 5060 Ti NVIDIA decode/filter/encode paths passed; the speed GPU run reported no fallbacks.
- Model and MCP tests cover legacy speed, repeated edits, source bounds, splits, detach, locked/invalid edits, persistence and undo/redo.

No completed-task Clipchamp-versus-OpenCutStudio performance benchmark was conducted. Agent-token cost, full process-family CPU time and peak memory were not measured. The static analyzer heap setting is a resource budget, not measured peak memory. No performance claim is made from output size or architecture alone.

## Next local-only work

1. Multi-selection and one atomic batch-edit operation, with group move/trim/delete and shared undo semantics. Keep track-lock and source-boundary validation in the model.
2. Preview reliability measurements using representative real projects: seek latency, playback drift, frame drops, proxy readiness and overlapping audio. Optimize only after measuring the producing boundary.
3. Offline subtitle import/edit/export and local audio cleanup. Treat automatic transcription as a separate explicit local-model feature with model size and hardware requirements.
4. More effects and animated titles using shared evaluated parameters and matching preview/export tests. Do not add preview-only effects that vanish during export.

The Windows-host identity question is answered; public web-bundle architecture and core workflow parity are partially answered; Clipchamp's internal engine and signed-in editing behavior remain unresolved. This pass delivers useful local features without asserting complete reverse engineering.

To run the updated source build, use `npm.cmd run electron` from OpenVideoEditor. The existing double-click launcher may select an older packaged build until the desktop package is rebuilt.
