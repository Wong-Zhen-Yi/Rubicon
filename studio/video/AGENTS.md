# Repository Guidelines

## Project Structure & Module Organization

OpenCutStudio uses React, TypeScript, Express, and Electron.

- `src/`: editor UI, timeline, preview, inspector, audio helpers, and styles.
- `shared/`: validated project model, immutable editing operations, export presets, and waveform utilities. Keep behavior shared by UI, REST, and MCP here.
- `server/`: persistence, project management, FFmpeg jobs, HTTP routes, and authenticated MCP tools.
- `electron/`: desktop lifecycle and native integrations.
- `tests/`: unit/integration tests; `tests/electron/` contains desktop workflows; `tests/large-media/` contains large-import checks.
- `public/`: demo media and favicon; `scripts/`: build and GPU utilities; `docs/`: documentation.

## Build, Test, and Development Commands

Use Node.js 22.12+ with FFmpeg and ffprobe on `PATH`.

- `npm ci`: install locked dependencies.
- `npm run dev`: start Vite at `http://127.0.0.1:5173` and the backend on port 4318.
- `npm run build`: type-check and build the frontend; `npm start` serves the production app.
- `npm run electron`: build and launch the desktop editor.
- `npm test`: run top-level TypeScript tests using `tsx` and Node's test runner.
- `npm run test:electron`: build Electron and run Playwright workflows.
- `npm run format`: apply Prettier to configured source and documentation paths.
- `npm run package:electron` / `npm run dist:electron`: create an unpacked app / installer under `release/gpu/`.

## Coding Style & Naming Conventions

Use strict TypeScript and functional React components. Follow Prettier: two-space indentation, single quotes, semicolons, 100-column lines, and ES5 trailing commas. Use PascalCase component filenames (`Timeline.tsx`), camelCase functions/variables, and lowercase utility filenames. Follow neighboring imports.

## Testing Guidelines

Name Node tests `*.test.ts` and Playwright tests `*.spec.ts`. Add regression coverage for changed behavior, especially validation, persistence, processing, and UI/MCP consistency. Use temporary workspaces and clean up fixtures. Run `npm test` and `npm run build`; run desktop tests for desktop/UI changes. No numeric coverage threshold is configured. `npm run test:large-import` checks uploads above 2 GiB and requires roughly 5 GiB of temporary space.

## Commit & Pull Request Guidelines

Follow history's short imperative subjects, such as `Add speed, color, and offline-safe editor features`. Keep commits focused. PRs should explain behavior changes, link relevant issues, list validation performed, and include screenshots for visible UI changes.

## Configuration & Agent Instructions

Keep `.data/` media, autosaves, and connection tokens out of commits. Use `VIDEO_EDITOR_DATA_DIR` for isolated workspaces and preserve loopback binding and approved-import boundaries.

Always update the double-click launcher delivery when changing the desktop app. Rebuild and refresh the packaged app used by `Open OpenCutStudio.cmd` (currently `release/gpu/win-unpacked/OpenCutStudio.exe`), update the launcher if its target changes, and verify it opens the latest build. Do not leave the launcher pointing to an outdated package after updating source or development builds. Preserve the user's project, media, profile, and preferences when replacing the package; close a running editor cleanly before replacing its files.

Always save 3D designs and associated exports in `C:\Users\Wong Remote Box\Documents\GitHub\FreeCAD-3D-Designs` unless the user explicitly requests another location.
