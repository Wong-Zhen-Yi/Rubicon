# Photo viewing Implementation Plan

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking. Do the tasks in order; each ends with the full test suite passing.

**Goal:** Let the household add a folder of pictures as a **Photos** library, browse it by album (folder), and look at each picture full screen on any paired device: next and previous, zoom, swipe, and details.

**Architecture:** A third library type, `photos`, next to `movies` and `shows`. Pictures go in a new `photos` table rather than `items`, so playback, watch state, live events and search, which all assume a video, stay untouched. Folders under a library root become albums in a new `albums` table. The scanner keeps its folder walk, offline-drive protection and pruning, and gains a picture indexer beside the video one. Thumbnails are made with ffmpeg, cached like posters and kept in the `JobPool` pattern from `src/media/artwork.ts`. Originals that browsers can show are sent as they are; others are converted to JPEG once and cached. The web app gets an album grid, a photo grid and a full-screen viewer.

**Tech Stack:** Node 24 + `node:sqlite`, ffmpeg/ffprobe (already required), vanilla JS modules in `web/`. No new npm dependencies: EXIF date and orientation come from a small parser in `src/exif.ts`.

## Global Constraints

- **Privacy (AGENTS.md):** tests and manual checks use only made-up pictures generated in an `mkdtemp` folder (`ffmpeg -f lavfi -i color=c=red:s=64x48 -frames:v 1 Album/IMG_0001.jpg`). Never open the real data folder or talk to ports 8420/18420. Scan errors and logs say what failed ("A photo could not be indexed."), never the file name. Paths are sent only to local callers, as for items.
- Existing video libraries must come through the database migration with every item, series, progress row and root-scan record intact.
- Contract-first: every new route is registered with `route(...)` and a schema in `src/contracts/catalog.ts`, with the shape written out by hand in `test/contracts.test.ts`.
- No `document.title` containing album or photo names (see the tab-title privacy spec).
- The user didn't ask for commits; skip commit steps unless asked.

## Decisions (2026-12-21)

1. **Whole computer:** a photos library can search the whole computer instead of chosen folders. Its roots are worked out at each scan (every drive on Windows; `/` plus mounted drives on Linux and macOS), skipping system and program folders, the Rubicon data folder, hidden folders and the folders of video libraries. Pictures under 256 px on their short side are skipped there, so icons and sprites stay out. The scan is light: picture sizes are read from file headers instead of running ffprobe, one file at a time, with a pause after every short burst of work, and any ffmpeg it does run gets the lowest process priority. Thumbnails are only made when someone looks.
2. **All photo formats:** JPEG, PNG, GIF, WebP, AVIF, BMP, TIFF, HEIC/HEIF, JPEG XL and camera RAW (DNG, CR2, CR3, NEF, NRW, ARW, SR2, ORF, RW2, RAF, PEF, SRW, 3FR, ERF, KDC, MRW, X3F). RAW files are shown from the JPEG preview the camera embeds in them; HEIC, TIFF and JPEG XL are converted with ffmpeg. A file nothing can decode gets a format tile. SVG and ICO are graphics, not photos, and are left out.
3. **All Photos album:** every photos library has an "All Photos" album first in its album list: every picture in the library, newest first, grouped by month. Photo lists are paged, because a whole-computer library can hold far more pictures than one answer should carry.
4. Videos in photo folders stay out of v1.

## Scope

**In v1**
- Photos library type in Settings → Libraries, either chosen folders or the whole computer
- Album = folder (nested folders become albums of their own, with their path as a breadcrumb), plus All Photos
- Every format listed above
- Album grid, photo grid (paged, lazy-loaded, sorted by date taken, then name), full-screen viewer
- Viewer: ← → keys, swipe, Esc/Back closes, double-tap or wheel/pinch zoom with pan, preload of neighbours, info panel (taken date, dimensions, file size, camera if EXIF has it), download original
- Home: a "Recent photos" shelf per photos library, so the `recent`-per-library rule still holds
- Activity page counts thumbnail work, and pausing background work pauses photo scans and thumbnails

**Later (not in this plan)**
- Slideshow, search by album name, map/GPS, editing or deleting, videos inside photo folders

---

### Task 1: Database migration v3

**Files:** `src/db.ts`, `test/db.test.ts` (new) or `test/catalog.test.ts`

The `libraries.type` column has `CHECK (type IN ('movies','shows'))`. SQLite can't alter a CHECK, so the table has to be rebuilt. Rebuilding is dangerous here: `DROP TABLE libraries` with `foreign_keys = ON` cascades and deletes every item, series and progress row. The migration runner already backs the file up first, but the step itself must be safe.

- [x] **Step 1: Failing test.** Build a v2 database with a movies library, a shows library, items, series, progress and root_scans. Open it with the new code. Assert every row survives, `PRAGMA foreign_key_check` is empty, `user_version` is 3, and a `photos` library can be inserted.
- [x] **Step 2: Runner support.** Let a `Migration` declare `foreignKeysOff: true`. `initializeDb` runs `PRAGMA foreign_keys = OFF` before `BEGIN` for it (the pragma does nothing inside a transaction), runs `foreign_key_check` before `COMMIT`, and turns keys back on afterwards.
- [x] **Step 3: Migration v3.** Create `libraries_new` with `CHECK (type IN ('movies','shows','photos'))`, copy rows, drop the old table, rename. Create the new tables:
  - `albums (id, library_id → libraries ON DELETE CASCADE, parent_id → albums, path, name, sort_name, cover_photo_id, added_at, UNIQUE(library_id, path))`
  - `photos (id, library_id → libraries ON DELETE CASCADE, album_id → albums ON DELETE CASCADE, path, size, mtime, name, sort_name, format, width, height, orientation, taken_at, camera, added_at, UNIQUE(library_id, path))`, indexes on `(album_id, taken_at, sort_name)` and `(library_id, added_at DESC)`.
- [x] **Step 4:** Update `SCHEMA` for fresh databases, `LibraryType`, and add `AlbumRow`/`PhotoRow`. Bump `SCHEMA_VERSION`.
- [x] **Step 5:** Run the suite.

### Task 2: EXIF reader

**Files:** `src/exif.ts` (new), `test/exif.test.ts` (new)

**Produces:** `readExif(file): Promise<{ takenAt: number | null; orientation: number; camera: string | null }>`

- [x] **Step 1: Failing tests** using JPEG bytes built in the test: an APP1 segment with a TIFF header in both byte orders, `DateTimeOriginal`, `Orientation` and `Make`/`Model`. Also: no EXIF, a truncated segment, a PNG.
- [x] **Step 2: Implement.** Also read width and height from headers (JPEG SOF, PNG IHDR, GIF, WebP VP8/VP8L/VP8X, BMP, TIFF IFD0, HEIF/AVIF `ispe`), and find the embedded JPEG preview in RAW files (TIFF-based: largest `JPEGInterchangeFormat` or JPEG-compressed strip in any IFD; RAF: header offset; CR3: `PRVW` box). Read at most the first 128 KiB, except when following a RAW preview offset. Walk JPEG markers to APP1 `Exif\0\0`, parse IFD0 and the EXIF sub-IFD. Never throw: bad data gives nulls and orientation 1. Dates are treated as local time, as cameras record them.
- [x] **Step 3:** Run the suite.

### Task 3: Scanner picture indexing

**Files:** `src/parse.ts`, `src/scanner.ts`, `src/catalog.ts`, `test/scanner` cases in `test/server.test.ts` or a new `test/photos.test.ts`

- [x] **Step 1: Failing tests** with a scratch library of generated pictures: nested folders become albums with the right parents; size and dimensions are stored; a changed file is re-read and an unchanged one isn't; a deleted file is pruned; an emptied root with ≥2 photos is retained (the existing unmounted-drive guard); hidden folders and `SKIP_DIRS` are skipped; a corrupt `.jpg` gives a generic error and no file name in `status.errors`.
- [x] **Step 2:** In `parse.ts` add `PHOTO_EXTENSIONS` and `BROWSER_PHOTO_EXTENSIONS`. Keep `IMAGE_EXTENSIONS` for posters as it is.
- [x] **Step 3:** Give `walk` an extension filter, so a photos library collects pictures and other libraries are unchanged. Don't attach subtitles or posters for pictures.
- [x] **Step 4:** In `scanLibrary`, branch on `lib.type === 'photos'` only at the indexing step: ffprobe for width/height (images are a single video stream), `readExif` for date/orientation/camera, swapping width and height for orientations 5–8. Album rows come from `path.relative(root, dirname)`. Keep the offline checks, `checkFolders` and pruning shared.
- [x] **Step 5:** `CatalogStore` gains `listPhotoFiles`, `upsertPhoto`, `ensureAlbum`, `finalizePhotoScan` (removes photos, then albums with no photos and no child albums, and picks each album's cover: its first photo by date).
- [x] **Step 6:** `listLibraries` counts photos for photos libraries. Run the suite.

### Task 3b: Whole-computer libraries and a light scan

**Files:** `src/db.ts` (`libraries.whole_computer`), `src/photo-roots.ts` (new), `src/scanner.ts`, `src/api.ts`, `web/settings.js`, tests

- [x] Roots come from an injectable function, so tests pass scratch folders and never walk the real disk.
- [x] The walk doesn't cross into another device below a root (a mounted drive is its own root), and doesn't follow folder links.
- [x] Skip list per platform, plus the data folder and video library folders; minimum 256 px short side.
- [x] Time-sliced walk and indexing: about 15 ms of work, then a 30 ms pause, one file at a time; `os.setPriority` on any ffmpeg/ffprobe it starts.
- [x] Settings: a "Search this whole computer" choice for photos libraries instead of folders.

### Task 4: Photo API and contracts

**Files:** `src/contracts/catalog.ts`, `src/api.ts`, `src/catalog.ts`, `test/contracts.test.ts`, `test/server.test.ts`

**Routes:**

| Route | Answer |
| --- | --- |
| `GET /api/libraries/:id` (photos) | `{ library, albums: AlbumSummary[] }`: id, parentId, name, crumbs (album names above it), count, cover image URL, first and last `takenAt` |
| `GET /api/albums/:id?offset=&limit=` | `{ album, total, photos: PhotoSummary[] }`: id, name, width, height, takenAt, size, format, `thumb` and `full` URLs, `viewable` |
| `GET /api/libraries/:id/photos?offset=&limit=` | All Photos: the same shape, every picture newest first |
| `GET /api/photos/:id` | `PhotoSummary` plus `camera`, `albumId`, `libraryId`, `previous`/`next` ids, and `path` for local callers only |

- [x] **Step 1: Failing contract tests** with the shapes written out by hand, including the third `libraryBrowse` variant (`items`, `series` or `albums`, never more than one), and `type` allowing `photos` in `libraryInfo`/`libraryListItem`.
- [x] **Step 2:** `validateLibrary` accepts `photos`. A photos library can't be changed to or from another type: there is no type change today, so just keep it that way.
- [x] **Step 3:** Implement the routes. Non-local callers never see `path`. Run the suite.

### Task 5: Thumbnails and full-size pictures

**Files:** `src/ffmpeg.ts`, `src/media/artwork.ts` (or a new `src/media/photos.ts`), `src/media.ts`, `src/api.ts`, tests

**Routes:** `GET /api/photos/:id/thumb?size=s|m` (s = 360 px wide, m = 1280 px), `GET /api/photos/:id/full`

- [x] **Step 1: Failing tests:** a thumbnail is a JPEG of the right width and cached (the second request starts no ffmpeg); a portrait picture with EXIF orientation 6 gives a portrait thumbnail; `full` for a `.jpg` sends the original bytes with byte-range support; `full` for a format browsers can't show sends a converted JPEG; an unreadable file is a 404 whose log line has no path.
- [x] **Step 2:** `FFmpeg.photoThumbnail(file, out, width, orientation)`: `-i file -frames:v 1 -vf <transpose/flip for orientation>,scale='min(iw,W)':-2 -q:v 4`. Many ffmpeg builds don't rotate stills by EXIF, so apply the orientation ourselves. Check on a generated picture whether ffmpeg already rotated it so it isn't turned twice.
- [x] **Step 3:** Cache as `cache/photos/<id>-<mtime>-<size>.jpg`. Jobs go through a `JobPool(2)`, follow `paused`, and are counted in `busy` and on the Activity page. `full` for a viewable format calls `sendFile` on the original with `private, max-age=86400`.
- [x] **Step 4:** Removing photos or a library deletes their cache files, the same way removed items' thumbnails are cleaned up today (check how, and match it).
- [x] **Step 5:** Run the suite.

### Task 6: Web: settings, rail and home

**Files:** `web/settings.js`, `web/app.js`, `web/lib.js` (icons), `src/catalog.ts` (`getHome`)

- [x] Add "Photos" to the library type select, with help text ("Each folder becomes an album.") and the count noun "photo/photos".
- [x] Rail and settings use a new `image` icon for photos libraries.
- [x] `getHome`: photos libraries get a `recent` entry of the newest photos (frame cards linking to the viewer). Continue watching and next up ignore them. Update the home contract and its test.
- [x] Empty-state wording names pictures for photos libraries ("No pictures were found in its folders.").

### Task 7: Web: album and photo grids

**Files:** `web/photos.js` (new), `web/app.js` (routes), `web/styles.css`, `test/layout.test.ts`

- [x] `libraryView` hands photos libraries to `photosLibraryView`: a grid of album cards (cover, name, count, date range) with a breadcrumb for nested albums, sorted by name or newest, using the existing sort controls and `preferences.js`.
- [x] Route `#/album/:id`: a square-cropped grid of `thumb?size=s` images with `loading="lazy"`, `decoding="async"` and `width`/`height` set so nothing jumps. Above about 2,000 photos, render in chunks as the page scrolls, like library paging today.
- [x] Unviewable pictures show a format tile instead of an image.
- [x] Layout test with a fixture album: the grid fits phone and desktop widths, and tiles keep their aspect ratio.

### Task 8: Web: full-screen viewer

**Files:** `web/photo-viewer.js` (new), `web/app.js`, `web/styles.css`, `test/layout.test.ts`

- [x] Route `#/photo/:id?album=:albumId`. It opens over the album, like the player keeps the folder in `.main`, so Back returns to the same scroll position.
- [x] Shows `thumb?size=m` at once, then swaps in `full` when it has loaded. Preloads the next and previous `m` images.
- [x] Controls: ← →, Esc, swipe left/right, swipe down to close on phones; double-tap/double-click toggles 1×/fit, pinch and wheel zoom up to the picture's real size with panning (pointer events, `touch-action: none` on the stage only); controls hide after 3 s idle.
- [x] Info panel (i): date taken, dimensions, size, format, camera, and the file path when local. Download link for the original.
- [x] `document.title` stays "Rubicon". Focus goes into the dialog and returns to the tile when it closes.
- [x] Layout tests: the viewer fills the viewport at phone and desktop sizes, the picture is contained not cropped, and arrow keys move to the next photo.

### Task 9: Docs and harness

**Files:** `README.md`, `docs/architecture.md`, `docs/mobile-ui.md`, `agent-harness/` (if its CLI lists libraries by type)

- [x] README feature list and a short "Photos" section: supported formats, album = folder, HEIC depends on the ffmpeg build.
- [x] Architecture: new tables, routes, the migration's foreign-key handling, and photos in the "what the web client assumes" list.
- [x] Make sure the harness CLI doesn't break on a `photos` library type.

---

## Risks

- **Migration v3** is the one step that can lose data. The foreign-keys-off path and its test (Task 1) come before anything else.
- **HEIC:** iPhone pictures are HEIC. ffmpeg reads them only in newer builds (7.1+, tiled HEIF). Detect this once (convert a generated HEIC if ffmpeg can encode one, otherwise just try at request time) and show an unsupported tile instead of failing.
- **Large libraries:** 50,000 photos means 50,000 ffprobe runs on the first scan. Reading the size from the image header in `src/exif.ts` (JPEG SOF, PNG IHDR, WebP VP8X) and skipping ffprobe for those formats would make scans much faster; do it if scanning is slow.
- **Thumbnail CPU:** the first look at a big album asks for hundreds of thumbnails. The `JobPool` limit plus browser lazy loading keeps that bounded; cancel queued jobs when the request is aborted (`res.destroyed`), as `frame()` does.

## Open questions for you

1. **Videos in photo folders** (phone clips): leave them out (v1 as written), or show them in the album and play them with the existing player? That means a photos library also has `items`.
2. **HEIC:** is it a must-have for v1 (most of your pictures from an iPhone), or is "depends on ffmpeg" fine?
3. **Timeline:** is browsing by album enough, or do you also want an "All photos" view by date in v1?
