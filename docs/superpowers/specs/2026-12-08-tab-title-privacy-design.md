# Tab title privacy (design)

Size: a tiny change.

## Intent

Browsers store `document.title` in history. Rubicon was setting titles like `Heat – Rubicon`, so a phone that paired via QR left library names in Safari/Chrome history. Tab title should always be just **Rubicon**.

## Goals

- Every app screen uses `document.title = 'Rubicon'` (or leaves it as Rubicon).
- No movie, show, episode, library, or search string in the tab title or history entry title.

## Non-goals

- No change to in-page headings (`h1`, cards, player chrome).
- No change to hash URLs (already ID-based).
- No per-device setting.

## Decided

- Approach 1: always Rubicon, including on the server computer.
- Remove the three assignments in `web/app.js` `render()` that set `` `${…title} – Rubicon` `` (mini-player resume, player open, general view). Keep existing `document.title = 'Rubicon'` on auth/splash/pairing paths.
- Optionally set `document.title = 'Rubicon'` once at the start of a successful render so title pages that previously relied on the dynamic assignment stay correct if something else changed it — simplest is set it in those branches to `'Rubicon'` or once after shell is ready.

## Tests

- If any test asserts `document.title` includes a media name, update it. Prefer a small check that after rendering a synthetic item view, title is exactly `Rubicon`.
