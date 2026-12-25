# Text, captions, and transitions

Implemented from the user-provided `clipchamp-text-transitions.md` investigation dated 14 October 2026. This is an original editor implementation of its user-facing capabilities. It does not execute the recovered Clipchamp bundle, recreate libverse, or load proprietary title plugins or catalog assets.

## Editing

- Drag a visible title directly in the preview. Position follows the pointer, respects canvas bounds and track locks, saves on release, and supports a single Undo. Cancellation discards the move. Dragging a title with position keyframes records its new position at the playhead.
- The inspector's Text tab supports fonts, weight, italic, alignment, text direction, wrapping, line height, letter spacing, selected-word styling, outlines, shadow, backgrounds, gradients, imported image fills and image masks.
- Import TTF, OTF, WOFF, or WOFF2 files from the Text library or inspector. Font bytes are embedded in the project, with a 2 MB file limit, ten fonts, and a 10 MB combined data limit. Unused embedded fonts can be removed from the library. System font families are resolved locally; imported fonts produce standalone glyph outlines in both preview and export. Unsupported glyphs use the system fallback.
- Entrance and exit effects include fades, directional slides, zoom, and an entrance typewriter. Pulse, float, and spin can run continuously. Animate the whole title, lines, words, or graphemes; stagger in forward, reverse, or deterministic shuffled order.
- Capture transform, opacity, and color keyframes at the playhead. Edit values and numeric replacement/addition/multiplication modes. Interpolation supports linear, stepped, and cubic Bézier curves; API keyframes can specify the four easing control values. Keyframe times are relative to the clip start.

## Captions

Import SRT, WebVTT, or JSON from the Text library. Cues become editable text clips on a Captions track, with explicit start times and durations. Download text clips as SRT. New ordinary titles stay on a separate Titles track.

JSON word times are relative to their cue, in seconds:

```json
[
  {
    "start": 1.25,
    "duration": 2,
    "text": "Hello world",
    "words": [
      { "text": "Hello", "start": 0, "end": 0.8 },
      { "text": "world", "start": 0.8, "end": 2 }
    ]
  }
]
```

Timed words highlight independently, including repeated words. Editing caption text clears its old word timings. Speech recognition is not part of the source report or this implementation.

## Clip transitions

Select the outgoing clip and choose an effect in the Transitions library or Basic inspector. Apply it to the next adjacent visual clip on the same track. Existing edges can be updated or removed. Track locks, conflicting edges, absent mask sources, and insufficient duration are validated atomically.

The catalog implements the report's 30 entries: crossfade, cross blur, black/white fade-through, four pushes, forward/reverse zoom, glitch, spin, blinds, page turn, collage, burn, pixelate, bloom, horizontal banding, vertical/horizontal diamonds, diagonal soft wipe, cube, reveal, four hard wipes, exchange, and flicker. Tile, soft wipe, and imported video masks are also available.

Transitions store explicit outgoing/incoming identities. They create render overlap using available source handles and clamp their length to the clips. Finite sources without handles use existing footage and can shorten the overall timeline. Removal restores the timing changes. Timeline extents exclude half the overlap at each boundary; a marker selects the transition midpoint. Remove a transition before dragging or trimming its connected clips on the timeline. Timing edits through the inspector/API remove incident transitions first.

Video masks use the red channel of imported video, fitted to the current output dimensions and retimed across the transition. Users supply the mask footage; proprietary, aspect-specific Clipchamp mask downloads are not included.

## Preview and export

Rich text uses shared self-contained SVG rendering; fonts are shaped into paths with Fontkit. Advanced transitions use a shared, alpha-aware pixel compositor. Export streams media frames through bounded FFmpeg decoders, creates a lossless temporary composition, then uses the existing encoder and audio pipeline. Cancellation stops child processes and cleans temporary output. Static legacy projects retain the existing export path.

Advanced visual composition runs on CPU, with GPU final encoding when available. Complex effects are original approximations, rather than pixel-identical reproductions of proprietary shaders. Cross blur uses a small sampling kernel; pushes and zooms omit the report's temporal multi-sample blur; page turn, cube, collage, burn, and other complex effects use simplified original algorithms. System fallback fonts and mixed-script text can vary across platforms. Embedded fonts and the shared compositor reduce preview/export differences, but identical pixels across font engines and resolutions are not guaranteed.

Implementation is covered by model, caption, font, transition-kernel, streaming composition, real video-mask, cancellation, CPU/GPU export regression, and desktop workflow tests. Browser checks cover dragging/Undo, embedded font import, caption import/highlighting, transition application, timeline markers, preview rendering, and actual MP4 exports.
