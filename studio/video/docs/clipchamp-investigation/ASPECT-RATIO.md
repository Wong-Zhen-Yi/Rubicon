# Canvas aspect ratios

Implemented from the 14 October 2026 Clipchamp aspect-ratio investigation. The source report establishes state and export boundaries but does not recover the original dropdown. OpenCutStudio uses an accessible native selector beside the preview, with Alt+R / Option+R focus, rather than claiming to reproduce that unknown component.

## State and editing

The seven named formats are Widescreen (16:9), Portrait (9:16), Square (1:1), Cinematic (21:9), Social (4:5), Vertical (2:3), and Classic (4:3).

`settings.aspectRatio` stores the named key alongside the existing reference-canvas width and height. `settings.aspectRatioManuallyUpdated` records that further automatic matching is disabled. UI and MCP/API selections use the undoable `setAspectRatio` operation, which assigns the named format's 1080 reference dimensions and sets the flag even when selecting the current ratio. Existing width/height settings operations remain supported and derive the named key when possible. Frame-rate-only changes preserve matching eligibility. Custom canvas dimensions remain supported and display as Custom.

Preview continues to consume canvas dimensions. Ratio changes do not rewrite clips, crops, source files, or durations. Undo/redo, autosaves, and saved project files preserve the ratio and eligibility flag.

## Automatic matching

New projects allow one automatic match when their first eligible video/image is placed on the timeline. Library imports alone do not resize the canvas. This placement trigger is an OpenCutStudio integration choice; the report does not establish the current Clipchamp hook. Projects without the new eligibility flag retain their existing canvas, preserving older saved work.

Matching follows the report's relative-error calculation, tolerance 0.3, and 16:9 fallback. Invalid dimensions and audio are excluded. The helper supports voting over supplied assets with the earliest asset breaking ties; the current add-clip command supplies one asset. Imported display metadata accounts for sample aspect ratio and rotation before matching. These metadata fields are not proof of source decodability.

The match disables further automatic changes even when the ratio stays the same. A changed canvas shows “We matched your media size.” for five seconds. Its Undo action restores the actual preceding canvas, retains the placed clip, and prevents another automatic match. Normal timeline Undo can undo the full placement transaction.

## Export dimensions

Resolution is independent of the project ratio. Standard 1080 dimensions are:

| Ratio | Dimensions |
| --- | --- |
| 16:9 | 1920 × 1080 |
| 9:16 | 1080 × 1920 |
| 1:1 | 1080 × 1080 |
| 21:9 | 2520 × 1080 |
| 4:5 | 1080 × 1350 |
| 2:3 | 1080 × 1620 |
| 4:3 | 1440 × 1080 |

The shared resolution constructor truncates calculated dimensions to even integers. Portrait formats use the standard dimension as width. Exceptions are 480 square (540 × 540), 480 portrait (540 × 960), and 4K cinematic (3840 × 1644). Consequently, 480 widescreen exports are now 852 × 480 rather than 854 × 480. The export dialog displays actual dimensions; bitrate scaling uses those dimensions. 4K is available as `resolution: "2160"` in the UI, API and MCP. Existing native codec probes and fallback handling apply to every output size.

The mathematical ratio map and pixel table are distinct: even-floor dimensions can approximate the named ratio. The cinematic 4K exception intentionally differs slightly from exact 21:9. Native fitting/composition follows the existing editor policy.

## Verification

Unit tests cover all seven formats across four output presets, exceptions, even-floor behavior, matching/voting, rotation/SAR metadata, manual protection, legacy compatibility, and persistence/undo/redo. Native export tests inspect actual portrait dimensions and video/audio metadata. Electron workflow tests cover automatic matching and its ratio-only Undo, all selector options, Alt+R focus, manual changes without clip mutation, and undo back to the previous canvas.
