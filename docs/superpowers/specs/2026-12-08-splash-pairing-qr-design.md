# Splash pairing QR (design)

Size: a small change. Short design.

## Intent

When Rubicon opens on the computer running the server, the privacy splash (logo + “Open library”) is the first thing you see. Putting the permanent pairing QR on that screen lets someone scan a phone before entering the library, without opening **Pair a device** first.

## Goals

- On the splash screen, when this browser is local (`me.local`), show the permanent pairing QR (same link/SVG as **Pair a device**).
- Keep **Open library** as the primary action; the QR is secondary.
- A short hint such as “Scan to pair a device” so the code’s purpose is clear.
- If pairing cannot load (for example Rubicon only listens on loopback), the splash looks as it does today — no QR, no error that blocks entry.
- Paired / non-local browsers: splash unchanged (no QR).

## Non-goals

- No “New code”, fullscreen pairing-code view, copy-link controls, or address picker on the splash.
- No change to when the splash appears (desktop privacy setting; once on touch).
- No new pairing API; reuse `POST /api/pair` without `reset`.
- No README rewrite beyond a brief mention if pairing docs already describe the dialog-only flow.

## Approaches considered

- **1. Inline QR on the splash (chosen).** Call existing `POST /api/pair`, render the default link’s SVG under the logo. Full dialog stays for new codes and alternate addresses.
- **2. Auto-open the Pair a device dialog on splash.** Reuses all UI but turns the quiet privacy gate into a modal. Rejected.
- **3. Extract a shared pairing panel for splash and dialog.** Cleaner long-term, more refactor than this needs. Rejected for now; a small helper in `web/pair.js` to fetch/render is fine if it avoids duplicating SVG wiring.

## Decided

- Change `showSplash(me)` in `web/app.js`. When `me.local`, after painting the base splash, load pairing in the background and insert a `.qr-frame` (reuse existing CSS from the pair dialog) plus a muted hint.
- Use the first entry in `links` (server already orders useful addresses first). People who need another origin use **Pair a device** after entering.
- Do not call `reset: true`. Splash must not rotate the permanent code just by opening Rubicon.
- Focus stays on **Open library** (current behaviour).
- Styling: keep the splash a single centered composition; QR sized modestly (similar to the dialog’s phone-friendly frame, e.g. capped around 200–240px), below the title and above the button — or between logo/title and the button if that reads cleaner. No cards beyond what the splash already uses.
- Tests: extend a headless layout/pairing-style check (e.g. `test/layout.test.ts` pattern) so a local splash shows a `.qr-frame svg`, and a non-local (or failed) path does not. Synthetic data only; no real library.

## Left to the builder

- Exact DOM order (logo → title → QR → hint → button vs logo → title → button with QR beside on wide screens). Prefer stacked center; one column.
- Whether to export a tiny `fetchPairingQr()` (or similar) from `web/pair.js` versus inlining the `api('/api/pair')` call in `showSplash`. Prefer a small shared helper if `openPairDialog` and splash would otherwise duplicate show-link SVG assignment.
- Copy for the hint line; keep it short and consistent with existing pairing wording.
- Docs: one sentence in README Pairing if it still says the QR only appears from the sidebar/tray.
