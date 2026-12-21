# 3D Model Viewing Plan

**Goal:** Browse 3D model files by folder and turn them around in an interactive viewer in the browser, on desktop and phones.

**Approach:** Build on the photos work. Add a `models` library type that reuses albums (folders), the light scanner (`walkPhotos`, `Pacer`, whole-computer search) and the grid pages. The browser does the rendering with three.js, which is stored in `web/vendor/` and never loaded from a CDN, so the viewer works offline and no library data leaves the network. The server only lists models and serves their files.

## Decisions (2026-12-21)

- 3D model files themselves, not rendered images.
- Blender files and common 3D formats; CAD (STEP, IGES) left for later.
- Whole-computer search too, with the same light scan as photos. The scan is disk-bound, so the GPU is used where it helps: the browser draws models and thumbnails with WebGL.

Status: built as planned, with these changes: sidecar files are served as `/api/models/:id/files/<path>` (the model itself too, so relative paths resolve), thumbnails are sent with `PUT`, and KTX2 textures are not supported yet.

## Questions asked before building

1. **"3D render" means model files** (glTF, OBJ, STL…). If you meant images rendered *from* 3D software (EXR, HDR), those belong in Photos instead: ffmpeg can tone-map them into thumbnails, which is a much smaller change.
2. **Formats in v1:** GLB/glTF, OBJ (+MTL), STL, PLY, FBX, 3MF, DAE and USDZ, all read by three.js loaders. `.blend` only if Blender is installed on the server; it converts the file to GLB once and caches it, as ImageMagick does for photos. CAD formats (STEP, IGES) are left for later.
3. **Its own library type**, not mixed into photo albums.

## Tasks

1. **Database and scan.** Migration 4 adds `models` to the `libraries.type` CHECK, using the same foreign-keys-off rebuild as migration 3. Add a `models` table (album, path, size, mtime, format, `thumb_at`). The scan records only the file and its folder; triangle counts and the like are measured by the viewer. `.gltf` and `.obj` files bring their `.bin`, `.mtl` and texture files along. Those sidecar files aren't listed as models.
2. **API and contracts.** The album and All Models routes mirror the photo ones. `GET /api/models/:id/file` serves the model. `GET /api/models/:id/files/*` serves its sidecar files and refuses any path outside the model's own folder (`..`, absolute paths, links). This is the main security risk, so it gets tests first.
3. **Thumbnails.** Use a picture the file already contains when there is one: 3MF `Metadata/thumbnail.png`, the `.blend` preview, a glTF image tagged as a thumbnail. Otherwise the browser that opens the album renders one, one model at a time and only for files under 50 MB, then uploads it (`PUT /api/models/:id/thumb`, a 512 px JPEG checked server-side). It is cached by id and file time and pruned like photo thumbnails. Until then, the tile shows the format.
4. **Viewer** (`web/model-viewer.js`, an overlay like the photo viewer). Orbit, pan and zoom by mouse and touch. The camera fits the model's bounding box. Soft studio lighting with a ground grid. Toggles for wireframe, axes and background. glTF animations play when the file has them. A details panel shows triangles, vertices, materials, size, file size and format. Draco, meshopt and KTX2 decoders are stored locally too. Phones ask before loading a file over 100 MB, and the renderer is released (`dispose`) on close so memory comes back.
5. **Web pages, settings and Home:** a "3D models" choice in the library type list, the album grid, and a "Recently added" shelf, reusing `photos.js` patterns.
6. **Docs:** README, architecture, and third-party licences (three.js and the decoders are all MIT or Apache).

## Tests (made-up models only)

- Tiny models written by the tests: a one-triangle GLB built by hand, an ASCII STL, and an OBJ with an MTL and a texture.
- Scan: folders become albums; sidecar files are attached to their model and aren't listed on their own; rescans and pruning work.
- Routes: contract shapes; a sidecar request trying to escape the folder (`../`, encoded `%2e%2e`, absolute paths, links) gets a 404.
- Headless Chrome with software WebGL (`--use-angle=swiftshader`): the viewer draws something that isn't blank, fits the model to the screen at desktop and phone sizes, closes back to the grid, and an uploaded thumbnail appears in the grid.

## Risks

- **Weight:** three.js plus its decoders is about 1.5 MB. It is loaded only when a models page opens, so the rest of the app stays fast.
- **Big models:** files of 200 MB+ can freeze a phone, hence the size prompt and the 50 MB cap on browser-made thumbnails.
- **No server-side rendering:** a model nobody has opened in a browser has no thumbnail. Rendering on the server would need a GPU or headless browser, which is too heavy for now.
