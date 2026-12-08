# Splash pairing QR Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the permanent pairing QR on the local privacy splash so a phone can pair before opening the library.

**Architecture:** Add `loadPairingQr(qrEl)` in `web/pair.js` that POSTs `/api/pair` without reset and fills a `.qr-frame`. `showSplash` in `web/app.js` mounts a hidden splash QR block when `me.local` and reveals it only on success. Reuse existing QR CSS; add a modest splash size rule.

**Tech Stack:** Vanilla JS modules, existing `api()` helper, Node test + headless Chrome layout fixture.

## Global Constraints

- No library data in logs or fixtures (AGENTS.md).
- Do not call `reset: true` from the splash.
- Non-local splash unchanged; pair failures leave splash without QR.
- User did not ask for commits in this run; skip commit steps unless asked.

---

### Task 1: `loadPairingQr` helper + layout test

**Files:**
- Modify: `web/pair.js`
- Modify: `test/layout.test.ts`
- Modify: `web/styles.css` (splash QR size)
- Modify: `web/app.js` (`showSplash`)
- Modify: `README.md` (one sentence in Pairing)

**Interfaces:**
- Produces: `export async function loadPairingQr(qr: HTMLElement): Promise<boolean>`
- Consumes: `api('/api/pair', { method: 'POST', body: {} })`, `links[0].svg`

- [x] **Step 1: Write the failing layout test** for `loadPairingQr` filling `.qr-frame svg`, and a failure path that leaves the frame empty.
- [x] **Step 2: Run** `node --test test/layout.test.ts` — expect new test FAIL.
- [x] **Step 3: Implement** `loadPairingQr` in `web/pair.js`.
- [x] **Step 4: Wire** `showSplash` + CSS + README.
- [x] **Step 5: Re-run** layout tests — expect PASS.
