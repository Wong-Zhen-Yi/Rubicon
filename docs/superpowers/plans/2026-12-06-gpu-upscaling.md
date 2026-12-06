# GPU Upscaling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the household turns it on, the server upscales videos below 1080p to 1080p with libplacebo on the GPU before streaming them to any device. A toggle on the details page, next to Play, controls it.

**Architecture:** `FFmpeg` gains a cached libplacebo probe and an upscale filter. `MediaService.decide()` adds an `upscaleTo` box to the transcode request when `config.upscale` is on, the probe passed, and the source is smaller than 1080p. That turns off direct play and stream copy. An upscaled run that fails retries once without upscaling. The web UI reads `GET /api/upscale` and writes `PUT /api/settings { upscale }`.

**Tech Stack:** Node 24 (TypeScript run directly), `node:test`, ffmpeg with libplacebo + Vulkan, vanilla JS web UI.

**Spec:** `docs/superpowers/specs/2026-12-06-gpu-upscaling-design.md`

## Global Constraints

- Branch first. `Main` has unrelated uncommitted work, so execute in a worktree or a new branch, and commit only files this plan touches.
- AGENTS.md privacy: never touch the real data folder, port 8420 or real media. Tests use `mkdtemp` folders and made-up files. Manual checks use a scratch server (`RUBICON_DATA_DIR=<scratch> RUBICON_PORT=8421`).
- Logs and status text never include file paths or names. Use `replaceAll(input, '<file>')` as the existing code does.
- No CPU fallback scaler (no lanczos/zscale upscale). If libplacebo can't run, behaviour is exactly as today.
- `upscale` defaults to `false`.
- Upscale target box: **1920×1080**, capped by the player's `maxHeight`. The height cap is `min(1080, maxHeight)` and the width cap is `round(height cap × 16/9)`.
- Scaler: libplacebo `upscaler=ewa_lanczossharp`.
- Copy: details-page toggle label `Upscale to 1080p`; Settings → Server checkbox `Upscale videos below 1080p`; status row `Upscaling`, with `Available` or `Not available: <reason>`. The reasons are `ffmpeg lacks libplacebo` and `no Vulkan GPU`.
- Run the full suite with `npm test`.

## Review Focus

1. **Widescreen 1080p** (1920×800, 1920×1036): already 1080p, so never upscale. Rule: upscale only when the source fits inside the box on both sides with room (`width < boxW && height < boxH`), never on height alone. Test it in Task 2.
2. **Toggle on, but the server has no libplacebo or Vulkan:** playback is identical to toggle off (direct play and copy kept). Test it in Task 2.
3. **The quality menu picks below the source** (720p source, maxHeight 480): this is the existing downscale path, with no upscale. Test it in Task 2.
4. **Burned-in picture subtitles plus upscale:** the overlay happens first, then the upscale. Test it in Task 1.
5. **libplacebo fails at runtime** (GPU busy, driver error): retry once without upscaling, and the existing hardware-to-CPU fallback still works after that. Test it in Task 2.

---

### Task 1: libplacebo probe and transcode args

**Files:**
- Modify: `src/ffmpeg.ts` (`TranscodeRequest` ~line 224, `FFmpeg` class ~66–115, `buildTranscodeArgs` ~271–340)
- Test: `test/ffmpeg.test.ts`

**Interfaces:**
- Produces:
  - `TranscodeRequest.upscaleTo?: { width: number; height: number } | null`, the box to fit inside. Null or missing means no upscale.
  - `export function upscaleFilter(box: { width: number; height: number }): string`: the filter text that takes software frames in and gives software `yuv420p` frames out.
  - `FFmpeg.upscaleWorks(): Promise<{ ok: boolean; reason: string | null }>`, cached per ffmpeg path and cleared in `refreshPaths()`.

- [ ] **Step 1: Write failing arg tests.** These are pure tests with no ffmpeg needed, so put them in a new top-level `test(...)` that isn't gated on `hasFfmpeg`. Build a base request (`format: 'hls'`, `hlsDir`, `copyVideo: false`, `maxHeight: 1080`, `burnSubtitle: null`, …) with `ConfigStore` on a `mkdtemp` folder, `hwAccel: 'none'`.
  - `upscale args use libplacebo inside the box and init Vulkan before the input`: with `upscaleTo: { width: 1920, height: 1080 }`, assert that `args.indexOf('-init_hw_device') < args.indexOf('-i')`, that the `-filter_complex` value contains `libplacebo=` and `w=1920:h=1080`, contains `force_original_aspect_ratio=decrease`, contains `upscaler=ewa_lanczossharp`, and does **not** contain `scale=-2`.
  - `no upscale keeps the downscale-only scale step`: with `upscaleTo: null`, the args contain no `-init_hw_device` and no `libplacebo`, and contain `scale=-2:`.
  - `burn-in overlays before upscaling`: with `burnSubtitle: 3` and `upscaleTo` set, the filter matches `/overlay.*libplacebo/`.
  - `vaapi uploads after the upscale`: with `hwAccel: 'vaapi'` and `upscaleTo` set, the filter matches `/libplacebo.*hwupload/`.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test test/ffmpeg.test.ts`. Expected: FAIL, because `upscaleTo` is ignored.

- [ ] **Step 3: Implement `upscaleFilter` and the `buildTranscodeArgs` branch.** The starting chain is `libplacebo=w=W:h=H:force_original_aspect_ratio=decrease:force_divisible_by=2:upscaler=ewa_lanczossharp:format=yuv420p`, followed by whatever download step this ffmpeg needs to hand software frames on (for example `,hwdownload,format=yuv420p`). Confirm it against real ffmpeg in Step 5 and adjust the text, not the tests' intent. When upscaling, push `-init_hw_device vulkan` before `-ss`/`-i`, and use `upscaleFilter` in place of `scale` in the chain. The `format=yuv420p` and vaapi `hwupload` suffixes stay after it.

- [ ] **Step 4: Implement `FFmpeg.upscaleWorks()`.** First check `ffmpeg -hide_banner -filters` output for `libplacebo`. If it's missing, return `{ ok: false, reason: 'ffmpeg lacks libplacebo' }`. Otherwise run a one-frame probe through the exact `upscaleFilter({width: 512, height: 288})` chain: `-init_hw_device vulkan -f lavfi -i color=c=black:s=256x144:r=24 -frames:v 1 -filter_complex [0:v]<chain>[v] -map [v] -f null -`, with a 15 s timeout like `encoderWorks`. A non-zero exit gives `{ ok: false, reason: 'no Vulkan GPU' }`. Cache the promise in a field cleared by `refreshPaths()`.

- [ ] **Step 5: Add an ffmpeg-gated test that upscaling really runs.** Add `await t.test('libplacebo upscales a 320x240 source to fit 1920x1080', { skip: … }, …)` inside the existing gated test. Skip it unless `(await ff.upscaleWorks()).ok`. Transcode `tsFile` to HLS with `upscaleTo: { width: 1920, height: 1080 }`, then ffprobe the first segment and assert it is `1440x1080`. If the probe says unavailable on this machine, record that in the commit message. The arg tests still cover the logic.

- [ ] **Step 6: Run the tests and confirm they pass.** Run `node --test test/ffmpeg.test.ts`. Expected: PASS (the gated test may be SKIP).

- [ ] **Step 7: Commit.** `git add src/ffmpeg.ts test/ffmpeg.test.ts && git commit -m "Add libplacebo upscale filter and availability probe"`

### Task 2: Upscale decision, setting and runtime fallback

**Files:**
- Modify: `src/config.ts` (`Config`, `DEFAULTS`, `sanitize`)
- Modify: `src/media.ts` (`MediaService` constructor ~149, `decide` ~246–305, progressive retry ~630–645, HLS retry ~735–765)
- Modify: `src/server.ts:57` (`onConfigChange`)
- Test: `test/config.test.ts`, `test/ffmpeg.test.ts`

**Interfaces:**
- Consumes: `FFmpeg.upscaleWorks()`, `TranscodeRequest.upscaleTo` (Task 1).
- Produces:
  - `Config.upscale: boolean` (default `false`).
  - `MediaService.refreshUpscale(): Promise<void>`: re-runs the probe and stores the result. It's called from the constructor without awaiting, and from `onConfigChange` after `ff.refreshPaths()`.
  - `MediaService.upscaleStatus(): { enabled: boolean; available: boolean; reason: string | null }`. Until the first probe finishes, `available` is `false` and `reason` is `null`.
  - `decide(...)` returns `upscaleTo: { width: number; height: number } | null`.

- [ ] **Step 1: Write the failing config test.** `test('upscaling starts off and only accepts booleans', …)`: a fresh `ConfigStore` has `upscale === false`. After `update({ upscale: 'yes' as any })` it's still `false`, and after `update({ upscale: true })` it's `true`.

- [ ] **Step 2: Write failing decision tests** in the gated ffmpeg test. Stub with `ff.upscaleWorks = async () => ({ ok: true, reason: null })` and `await media.refreshUpscale()`, and restore in `finally`. Make three new synthetic files with lavfi `testsrc`: `Small (2024).mp4` 640×480 H.264/AAC, `Wide (2024).mp4` 1920×800, `Mid (2024).mp4` 1280×720. Then test:
  - `upscale on: small source is upscaled and loses direct play and copy`: `decide(small, 'format=hls&vc=h264&ac=aac&containers=mp4')` gives `upscaleTo` deep-equal to `{ width: 1920, height: 1080 }`, with `copyVideo === false`, `direct === false`, and `videoKbps` greater than what the same call gives with upscaling off and `forceTranscode=1`. The bitrate follows the 1080 box, not the 480 source.
  - `widescreen 1080p is never upscaled`: `decide(wide, …)` gives `upscaleTo === null`.
  - `maxHeight caps the box`: `decide(small, '…&maxHeight=720')` gives `{ width: 1280, height: 720 }`. `decide(mid, '…&maxHeight=480')` gives `null`.
  - `setting off or probe failed keeps today's decision`: with `upscale: false`, and separately with the probe stubbed `{ ok: false, reason: 'no Vulkan GPU' }`, `decide(small, …)` has `upscaleTo === null` and `copyVideo === true`.
  - `failed upscale retries without upscaling`: copy the hardware-fallback test (line ~167), with `store.update({ upscale: true })` and the probe stubbed ok. Wrap `ff.spawnStream` so that any args containing `libplacebo` have the whole `-filter_complex` value replaced with `[0:V:0]nonexistentfilter[v]` before calling the original. That guarantees the first attempt fails, even on machines with no Vulkan. Play `small` over `hls-mse`. Assert that the playlist matches `/#EXTINF:/`, `playStatus(sessionId).upscaleFallback === true`, and `error === null`. Restore `spawnStream` in `finally`.

- [ ] **Step 3: Run the tests and confirm they fail.** Run `node --test test/config.test.ts test/ffmpeg.test.ts`. Expected: FAIL.

- [ ] **Step 4: Implement the config field.** Add `upscale` to `Config`, `DEFAULTS` (`false`) and `sanitize` (keep it only if it's a boolean), with a doc comment in the style of `translateTitles`.

- [ ] **Step 5: Implement the decision.** In `decide`: `boxH = min(1080, maxHeight)` and `boxW = round(boxH * 16 / 9)`. `upscaleTo = config.upscale && this.upscaleAvailable && v.width && v.height && v.width < boxW && v.height < boxH ? { width: boxW, height: boxH } : null`. When `upscaleTo` is set, `direct` and `copyVideo` are false, `hevcTag` is false, and the bitrate row uses `boxH`. Return `upscaleTo`, and pass it through wherever `decide`'s result is spread into a `TranscodeRequest`.

- [ ] **Step 6: Implement the runtime fallback.** In both retry paths, when the first attempt failed and `request.upscaleTo` is set, first retry with `upscaleTo: null` (same encoder), set `sess.upscaleFallback = true`, and log `[transcode] upscaling failed for item <id>; retrying without it.` If that also fails, the existing hardware-to-CPU retry applies unchanged. Expose `upscaleFallback` in `playStatus`.

- [ ] **Step 7: Wire `refreshUpscale`.** Call it from the constructor and from `server.ts` `onConfigChange`.

- [ ] **Step 8: Run the tests and confirm they pass.** Run `npm test`. Expected: all PASS (gated tests may SKIP).

- [ ] **Step 9: Commit.** `git add src/config.ts src/media.ts src/server.ts test/config.test.ts test/ffmpeg.test.ts && git commit -m "Upscale sub-1080p sources when enabled, falling back on failure"`

### Task 3: API for the toggle

**Files:**
- Modify: `src/api.ts` (`GET /api/settings` ~313, `PUT /api/settings` ~329)
- Test: `test/server.test.ts`

**Interfaces:**
- Consumes: `MediaService.upscaleStatus()`, `Config.upscale`.
- Produces:
  - `GET /api/upscale` returns `{ enabled: boolean; available: boolean; reason: string | null }`. It's available to any trusted client.
  - `GET /api/settings` gains `upscale: { available: boolean; reason: string | null }`.
  - `PUT /api/settings` accepts `upscale` from paired devices. It is **not** in `LOCAL_ONLY_SETTINGS`.

- [ ] **Step 1: Write failing server tests**, following the existing `mkdtemp` server pattern in `test/server.test.ts`:
  - `upscale setting round-trips through the API`: `GET /api/upscale` gives `enabled === false`. After `PUT /api/settings { upscale: true }`, `GET /api/upscale` gives `enabled === true`.
  - `a paired device can flip upscaling`: using the test's paired-device client path (non-local), `PUT { upscale: true }` returns 200, not 403.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `node --test test/server.test.ts`. Expected: FAIL (404 on `/api/upscale`).

- [ ] **Step 3: Implement.** Add `'upscale'` to the `allowed` list, add `upscale` to the `GET /api/settings` response, and add the `GET /api/upscale` route returning `media.upscaleStatus()`.

- [ ] **Step 4: Run the tests and confirm they pass.** Run `npm test`. Expected: PASS.

- [ ] **Step 5: Commit.** `git add src/api.ts test/server.test.ts && git commit -m "Expose the upscale setting and its availability"`

### Task 4: Details-page toggle, Settings switch, docs

**Files:**
- Modify: `web/app.js` (`itemView` ~1217–1236, series `drawActions` ~1108–1125)
- Modify: `web/settings.js` (`serverTab` ~412–480)
- Modify: `README.md` (settings section)

**Interfaces:**
- Consumes: `GET /api/upscale`, `PUT /api/settings { upscale }`, `GET /api/settings`'s `upscale` field (Task 3).

- [ ] **Step 1: Details page.** In `itemView`, fetch `/api/upscale` alongside the item (`Promise.all`). Show `h('label.check', checkbox, 'Upscale to 1080p')` inside `div.actions` after the Play buttons, only when `available` is true and the video is below the box (`m.video.width < 1920 && m.video.height < 1080`). On change, `PUT /api/settings { upscale: checked }`. On failure, revert the checkbox and `toast(err.message, 'error')`.

- [ ] **Step 2: Series page.** In `drawActions`, show the same toggle after the next-up Play button when there is a next-up episode, it's available, and the next-up episode's `height < 1080`. Episode summaries carry `height` but not `width`, so height alone is acceptable here. Fetch `/api/upscale` once per series view. Factor the checkbox into one `upscaleToggle(state)` helper in `web/app.js`, used by both pages.

- [ ] **Step 3: Settings → Server.** Add the checkbox `Upscale videos below 1080p` next to "Show titles in English", included in the save body. Disable it with the reason shown when it's unavailable. Add a Status row: `Upscaling`, then `Available` (`span.ok`) or `Not available: <reason>` (`span.bad`).

- [ ] **Step 4: Check it in a real browser against a scratch server.** Start it with `RUBICON_DATA_DIR=<mkdtemp> RUBICON_PORT=8421 npm start`. Add a scratch library with a made-up `Movies/Test Movie (2001)/Test Movie (2001).mp4` (640×480, generated by lavfi). Then, with `/agent-skills:device-preview` at iPhone size:
  - The toggle shows on the details page.
  - Flipping it persists across a reload and shows up in Settings → Server.
  - Playback starts.
  - The toggle is hidden for a 1920×1080 synthetic file.
  - If the probe is unavailable on this machine, confirm instead that the toggle is hidden and the Status row shows the reason.

- [ ] **Step 5: README.** In the settings section, describe the toggle in a few lines: what it does, the GPU and libplacebo requirement, and that it starts off.

- [ ] **Step 6: Run the full suite.** Run `npm test`. Expected: PASS.

- [ ] **Step 7: Commit.** `git add web/app.js web/settings.js README.md && git commit -m "Add upscale toggle to details pages and server settings"`
