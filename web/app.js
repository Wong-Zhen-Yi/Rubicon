import { ApiError, announce, api, fill, clock, episodeCode, h, icon, languageName, libraryIcon, prefs, resolutionLabel, runtime, bytes, store, toast } from './lib.js';
import { applyChange, keepFocus, liveCard, onStateChange, redrawCards, watchLive } from './live.js';
import { homeShortcutHelp, loadPairingQr, openPairDialog } from './pair.js';
import { playerView } from './player.js';
import { settingsView } from './settings.js';
import { storageBrowser } from './storage.js';

import { activityView, applyAppearance } from './preferences.js';
import { interactiveCard, libraryTools, saveButton, savedTitles } from './browse.js';
import { photoCard, photoGridView, photosLibraryView } from './photos.js';
import { closePhotoViewer, showPhoto } from './photo-viewer.js';
import { modelCard, modelGridView, modelsLibraryView } from './models.js';
import { closeModelViewer, showModel } from './model-viewer.js';
import { lockButton, lockNow, lockState, onLockChange, openUnlock, refreshLock } from './lock.js';

applyAppearance();
const app = document.getElementById('app');
export const state = { me: null, libraries: [] };

// ---------- Routing ----------
const routes = [
  [/^\/$/, homeView],
  [/^\/watchlist$/, watchlistView],
  [/^\/activity$/, activityView],
  [/^\/library\/(\d+)$/, libraryView],
  [/^\/series\/(\d+)$/, seriesView],
  [/^\/item\/(\d+)$/, itemView],
  [/^\/watch\/(\d+)$/, playerView],
  [/^\/album\/(\d+)$/, (ctx) => photoGridView(ctx, 'album')],
  [/^\/photos\/(\d+)$/, (ctx) => photoGridView(ctx, 'all')],
  [/^\/photo\/(\d+)$/, photoView],
  [/^\/models\/(\d+)$/, (ctx) => modelGridView(ctx, 'all')],
  [/^\/model\/(\d+)$/, modelView],
  [/^\/search$/, searchView],
  [/^\/settings(?:\/(\w+))?$/, settingsView],
];

let cleanup = null;
/** The page in `.main` hears about watch-state changes here (see live.js). */
let onWatch = null;
let renderSeq = 0;
let activePlayer = null;
let miniPlayerSeq = 0;
const compactNavigation = matchMedia('(max-width: 760px)');
compactNavigation.addEventListener('change', renderRail);
window.addEventListener('resize', syncPhoneChrome, { passive: true });

/** What a page shows, by its address, to check whether it's still there after a folder locks. */
const RESOURCES = [
  [/^\/(?:library|photos|models)\/(\d+)$/, (id) => `/api/libraries/${id}`],
  [/^\/series\/(\d+)$/, (id) => `/api/series/${id}`],
  [/^\/(?:item|watch)\/(\d+)$/, (id) => `/api/items/${id}`],
  [/^\/album\/(\d+)$/, (id) => `/api/albums/${id}?limit=1`],
  [/^\/photo\/(\d+)$/, (id) => `/api/photos/${id}`],
  [/^\/model\/(\d+)$/, (id) => `/api/models/${id}`],
];

async function gone(url) {
  try {
    await api(url);
    return false;
  } catch (err) {
    return err.status === 404;
  }
}

/** Folders showed or hid on this device: close what's now locked, and redraw the rest. */
onLockChange(async (kind) => {
  renderRail();
  refreshLibraries().catch(() => {});
  if (kind === 'locked') {
    if (activePlayer && await gone(`/api/items/${activePlayer.itemId}`)) closeActivePlayer();
    const { path } = currentRoute();
    const hit = RESOURCES.map(([re, url]) => [path.match(re), url]).find(([m]) => m);
    if (hit && await gone(hit[1](hit[0][1]))) {
      closePhotoViewer();
      closeModelViewer();
      return go('/', { replace: true });
    }
  }
  contentKey = null; // The same page, drawn again with what's now shown.
  render();
});

const live = watchLive((changes) => {
  redrawCards(changes);
  onWatch?.(changes);
});

/** Forget the page in `.main`, before it is replaced. */
function dropView() {
  if (cleanup) {
    try { cleanup(); } catch {}
    cleanup = null;
  }
  onWatch = null;
  contentKey = null;
}

function syncMiniClass() {
  document.body.classList.toggle('has-mini-player', Boolean(activePlayer && activePlayer.view.isMini()));
}

function closeActivePlayer() {
  miniPlayerSeq++;
  if (!activePlayer) {
    syncMiniClass();
    return;
  }
  const current = activePlayer;
  activePlayer = null;
  try {
    current.view.cleanup();
  } catch {}
  current.view.el.remove();
  syncMiniClass();
}

function playerCallbacks(itemId) {
  return {
    onMinimize({ fallback }) {
      syncMiniClass();
      if (canGoBack()) history.back();
      else go(fallback, { replace: true });
    },
    onExpand() {
      go(`/watch/${itemId}`);
    },
    onClose() {
      closeActivePlayer();
    },
    async onPlayItem(target) {
      if (!target) return;
      closeActivePlayer();
      const loadSeq = ++miniPlayerSeq;
      const host = document.querySelector('.player-host');
      if (!host) return;
      try {
        const q = new URLSearchParams();
        if (target.position && !target.watched) q.set('t', String(Math.floor(target.position)));
        const view = await playerView({
          params: [String(target.id)],
          query: q,
          mini: true,
          ...playerCallbacks(target.id),
        });
        if (loadSeq !== miniPlayerSeq) {
          view.cleanup();
          return;
        }
        activePlayer = { itemId: target.id, view };
        fill(host, view.el);
        syncMiniClass();
      } catch (err) {
        if (loadSeq !== miniPlayerSeq) return;
        toast(err.message || 'Could not play next video', 'error');
      }
    },
  };
}

/**
 * Every history entry the app renders carries `idx`, how many app pages lie behind it, and `scrollY`, where
 * the page was scrolled to. `idx` tells the player whether history.back() stays inside the app, and
 * `scrollY` puts a page back where it was when the user returns to it with Back.
 *
 * Scroll is also kept in memory by `idx`. Safari throttles replaceState during long scrolls, so relying on
 * history.state alone can lose the place in a folder; the map is what Back falls back to.
 */
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
let entryIdx = -1;
let replacing = false;
/** Route key (`path` or `path?qs`) of the content page currently in `.main`, including under the player. */
let contentKey = null;
const scrollByIdx = new Map();
let ignoreScrollSave = false;

function routeKey(path, query) {
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Navigate to an app path. `replace` swaps the current history entry instead of adding one. */
export function go(path, { replace = false } = {}) {
  if (!replace) {
    clearTimeout(scrollTimer);
    saveScroll(true);
    location.hash = '#' + path;
    return;
  }
  replacing = true;
  location.replace('#' + path);
}

/** True when the previous history entry is a page of this app, so going back doesn't leave it. */
export function canGoBack() {
  return entryIdx > 0;
}

/** Update the current history entry, keeping the state already on it. Pass `url` to change the address too. */
export function updateEntry(patch, url) {
  try {
    history.replaceState({ ...history.state, ...patch }, '', url);
  } catch {
    // Safari throttles replaceState; memory scroll (scrollByIdx) still keeps the place.
  }
}

// Remember the scroll position so Back (including Android's back button) restores it.
// The player and the loading placeholder aren't the page the entry belongs to, so their scroll isn't kept.
// `flush` writes history.state; scroll ticks only update memory to avoid Safari's replaceState throttle.
function saveScroll(flush = false) {
  if (ignoreScrollSave) return;
  if ((activePlayer && !activePlayer.view.isMini()) || document.querySelector('.main > .skeleton')) return;
  const y = Math.round(window.scrollY);
  if (entryIdx >= 0) scrollByIdx.set(entryIdx, y);
  if (flush) updateEntry({ scrollY: y });
}

function restoreScroll(y) {
  ignoreScrollSave = true;
  window.scrollTo(0, y);
  if (entryIdx >= 0) scrollByIdx.set(entryIdx, y);
  // Let the scroll event from scrollTo settle before saving positions again.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => { ignoreScrollSave = false; });
  });
}

let scrollTimer = 0;
window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  const hash = location.hash;
  scrollTimer = setTimeout(() => {
    if (location.hash === hash) saveScroll(false);
  }, 150);
}, { passive: true });
// pointerdown so a tap on non-interactive page chrome dismisses menus on iPhone (click often never fires there).
// Also flush scroll on a link press before the address changes — more reliable than waiting for click on iOS.
document.addEventListener('pointerdown', (e) => {
  for (const menu of document.querySelectorAll('.rail details[open], .ep-options[open]')) {
    if (!menu.contains(e.target)) menu.open = false;
  }
  const link = e.target.closest?.('a[href^="#"]');
  if (!link || e.button !== 0) return;
  clearTimeout(scrollTimer);
  saveScroll(true);
}, true);
// Following a link saves at once, before the page changes. A tap soon after scrolling would otherwise
// leave the save above still waiting, and it gives up once the address has changed.
document.addEventListener('click', (e) => {
  const link = e.target.closest?.('a[href^="#"]');
  if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  clearTimeout(scrollTimer);
  saveScroll(true);
}, true);

function currentRoute() {
  const raw = location.hash.slice(1) || '/';
  const [path, qs] = raw.split('?');
  return { path, query: new URLSearchParams(qs ?? '') };
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * Swap the main view. Where supported, the change cross-fades and a clicked poster grows into the
 * title page's artwork (both carry view-transition-name: hero-art).
 */
function swapView(update) {
  if (!document.startViewTransition || reducedMotion.matches || store.get('reduceMotion', false) || document.hidden) {
    update();
    return Promise.resolve();
  }
  const t = document.startViewTransition(update);
  // A newer navigation skips this transition, which rejects `ready` (and `finished` if the
  // update threw). The view still swaps, so swallow those to avoid unhandled rejections.
  t.ready.catch(() => {});
  t.finished.catch(() => {}).finally(clearHeroMarks);
  return t.updateCallbackDone.catch(() => {});
}

function clearHeroMarks() {
  for (const el of document.querySelectorAll('.card .art[style*="view-transition-name"]')) el.style.viewTransitionName = '';
}

// Mark the poster the user clicked so the view transition can morph it into the title page artwork.
document.addEventListener('click', (e) => {
  const card = e.target.closest?.('a.card');
  if (!card || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  clearHeroMarks();
  // Only title pages have a matching element, and a name must be unique on both sides.
  if (!/^#\/(item|series)\//.test(card.getAttribute('href') ?? '') || document.querySelector('.title-layout > .art')) return;
  const art = card.querySelector('.art');
  if (art) art.style.viewTransitionName = 'hero-art';
});

let busyTimer = 0;
function setBusy(on) {
  clearTimeout(busyTimer);
  const bar = document.querySelector('.loadbar');
  const main = document.querySelector('.main');
  if (on) {
    main?.setAttribute('aria-busy', 'true');
    // Only show the bar for loads slow enough to notice.
    busyTimer = setTimeout(() => bar?.classList.add('on'), 150);
  } else {
    main?.removeAttribute('aria-busy');
    bar?.classList.remove('on');
  }
}

/** After a navigation, put focus somewhere sensible so keyboard and screen reader users keep their place. */
function routeFocus(main) {
  if (main.contains(document.activeElement) && document.activeElement !== main) return;
  const target = main.querySelector('[autofocus]') ?? main.querySelector('h1');
  if (!target) return;
  if (target.matches('h1')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

let firstRender = true;
async function render() {
  const seq = ++renderSeq;
  const { path, query } = currentRoute();
  const pairing = pairingCodeIn(path);
  if (pairing) return redeemPairing(pairing);
  if (!state.me) return;
  const entry = history.state;
  if (Number.isInteger(entry?.idx)) entryIdx = entry.idx;
  else {
    // A new entry: one deeper than the page it came from, or the same depth when it replaced that page.
    entryIdx = replacing ? Math.max(0, entryIdx) : entryIdx + 1;
    updateEntry({ idx: entryIdx });
  }
  replacing = false;
  const restoreY = Number(entry?.scrollY) || scrollByIdx.get(entryIdx) || 0;
  const hit = routes.map(([re, view]) => [path.match(re), view]).find(([m]) => m);
  const isPlayer = hit && hit[1] === playerView;
  const key = routeKey(path, query);
  ensureShell();
  markRail(path);
  const main = document.querySelector('.main');

  if (hit && hit[1] === photoView) {
    // The viewer opens over the album, like the player, so Back finds the grid where it was.
    closeModelViewer();
    setBusy(false);
    await showPhoto(Number(hit[0][1]), query);
    document.title = 'Rubicon';
    return;
  }
  if (hit && hit[1] === modelView) {
    closePhotoViewer();
    setBusy(false);
    await showModel(Number(hit[0][1]), query);
    document.title = 'Rubicon';
    return;
  }
  closePhotoViewer();
  closeModelViewer();

  if (isPlayer) {
    // Leave the folder/title page in `.main` so Back can put the viewer exactly where they were.
    const [m] = hit;
    const targetId = Number(m[1]);
    if (activePlayer && activePlayer.itemId === targetId) {
      activePlayer.view.setMini(false);
      syncMiniClass();
      setBusy(false);
      // Never put library titles in document.title: browsers keep them in history.
      document.title = 'Rubicon';
      return;
    }
    closeActivePlayer();
    setBusy(true);
    try {
      const out = await playerView({ params: m.slice(1), query, main, ...playerCallbacks(targetId) });
      if (seq !== renderSeq) {
        out?.cleanup?.();
        return;
      }
      setBusy(false);
      const host = document.querySelector('.player-host');
      activePlayer = { itemId: targetId, view: out };
      fill(host, out.el);
      syncMiniClass();
      document.title = 'Rubicon';
    } catch (err) {
      if (seq !== renderSeq) return;
      setBusy(false);
      if (err instanceof ApiError && err.status === 401) return;
      dropView();
      fill(main, emptyState('Something went wrong', err.message, h('button.btn', { type: 'button', onclick: render }, 'Try again')));
    }
    return;
  }

  // Back from the player (or expanding the mini player away): the folder is still in `.main`.
  // Title/series pages may have no cleanup function; contentKey alone means that page owns `.main`.
  if (
    contentKey === key
    && main.firstElementChild
    && !main.firstElementChild.classList.contains('skeleton')
  ) {
    if (activePlayer && !activePlayer.view.isMini()) closeActivePlayer();
    else syncMiniClass();
    setBusy(false);
    restoreScroll(restoreY);
    document.title = 'Rubicon';
    return;
  }

  dropView();

  if (activePlayer && !activePlayer.view.isMini()) closeActivePlayer();
  else syncMiniClass();

  // Keep the previous page on screen while the next one loads; only an empty shell gets a placeholder.
  if (!main.hasChildNodes()) fill(main, skeleton());
  const show = async (el) => {
    const initial = firstRender;
    firstRender = false;
    await (initial ? (fn) => fn() : swapView)(async () => {
      fill(main, el);
      restoreScroll(restoreY);
      // Let the title artwork decode (briefly) so the poster doesn't morph into an empty box.
      const hero = main.querySelector('.title-layout > .art img');
      if (hero && document.startViewTransition) {
        await Promise.race([hero.decode().catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
      }
    });
    // View transitions can settle the scroll after the update callback; put it back.
    restoreScroll(restoreY);
    if (!initial) routeFocus(main);
  };
  if (!hit) {
    await show(emptyState('This page does not exist', 'Head back to your library.', h('a.btn', { href: '#/' }, 'Go home')));
    return;
  }
  const [m, view] = hit;
  setBusy(true);
  try {
    const out = await view({ params: m.slice(1), query, main });
    if (seq !== renderSeq) {
      out?.cleanup?.();
      return;
    }
    cleanup = out?.cleanup ?? null;
    onWatch = out?.onWatch ?? null;
    contentKey = key;
    setBusy(false);
    if (out?.el) await show(out.el);
    if (seq !== renderSeq) return;
    out?.onShown?.();
    document.title = 'Rubicon';
  } catch (err) {
    if (seq !== renderSeq) return;
    setBusy(false);
    if (err instanceof ApiError && err.status === 401) return;
    await show(emptyState('Something went wrong', err.message, h('button.btn', { type: 'button', onclick: render }, 'Try again')));
  }
}

function skeleton() {
  const block = (n, frames) => h('section.shelf', { 'aria-hidden': 'true' },
    h('div.shelf-head', h('div.skel.skel-line')),
    h('div.row', { class: frames ? 'frames' : undefined }, Array.from({ length: n }, () =>
      h('div.card', h('div.art.skel', { class: frames ? 'wide' : undefined }), h('div.skel.skel-line.short')))),
  );
  return h('div.skeleton', h('p.visually-hidden', { role: 'status' }, 'Loading'), block(5, true), block(8, false));
}

window.addEventListener('hashchange', render);
window.addEventListener('rubicon:signed-out', () => {
  state.me = null;
  showPairScreen('This device isn’t paired any more. Pair it again to keep watching.');
});

// ---------- Shell ----------
function ensureShell() {
  if (document.querySelector('.shell')) return;
  fill(app,
    h('a.skip-link', { href: '#main', onclick: (e) => { e.preventDefault(); routeFocus(document.querySelector('.main')); } }, 'Skip to content'),
    h('div.loadbar', { 'aria-hidden': 'true' }),
    h('div.shell',
      h('nav.rail', { 'aria-label': 'Main' }),
      h('main.main', { id: 'main' }),
    ),
    h('div.player-host'),
  );
  renderRail();
  syncPhoneChrome();
}

/** Keep the load bar under the sticky phone nav, and open rail menus under their tabs. */
function syncPhoneChrome() {
  const rail = document.querySelector('.rail');
  if (!rail) return;
  document.documentElement.style.setProperty(
    '--phone-rail-bottom',
    compactNavigation.matches ? `${Math.round(rail.getBoundingClientRect().height)}px` : '0px',
  );
  for (const menu of document.querySelectorAll('.rail details[open]')) placeRailMenu(menu);
}

function placeRailMenu(disclosure) {
  const menu = disclosure.querySelector('.rail-menu');
  if (!menu || !compactNavigation.matches) return;
  const tab = disclosure.getBoundingClientRect();
  const safeL = 8;
  const safeR = 8;
  // Narrow enough to sit under a tab; still roomy for library names.
  const width = Math.min(16 * 16, window.innerWidth - safeL - safeR);
  menu.style.width = `${width}px`;
  menu.style.maxWidth = `${width}px`;
  menu.style.top = `${Math.round(tab.bottom + 4)}px`;
  let left = tab.left + tab.width / 2 - width / 2;
  // The rightmost tab (More) right-aligns so the panel stays attached to it.
  if (disclosure === disclosure.parentElement?.lastElementChild) left = tab.right - width;
  left = Math.min(Math.max(left, safeL), window.innerWidth - safeR - width);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.right = 'auto';
}

export async function refreshLibraries() {
  state.libraries = await api('/api/libraries');
  renderRail();
}

function renderRail() {
  const rail = document.querySelector('.rail');
  if (!rail) return;
  const primary = [
    h('a', { href: '#/', 'data-path': '/' }, icon('home'), 'Home'),
    h('a', { href: '#/search', 'data-path': '/search' }, icon('search'), 'Search'),
  ];
  const libraries = state.libraries.map((l) =>
    h('a', { href: `#/library/${l.id}`, 'data-path': `/library/${l.id}` }, icon(libraryIcon(l.type)), l.name, h('span.count', String(l.count))),
  );
  const activity = h('a', { href: '#/activity', 'data-path': '/activity' }, icon('activity'), 'Activity');
  const saved = h('a', { href: '#/watchlist', 'data-path': '/watchlist' }, icon('list'), 'Watchlist');
  const settings = h('a', { href: '#/settings', 'data-path': '/settings' }, icon('gear'), 'Settings');
  // Locked folders are hidden until their PIN is entered on this device; while any is open, this locks them again.
  const unlocked = lockState.unlocked.length > 0;
  const lockEntry = h('a', {
    href: '#', 'data-lock': unlocked ? 'open' : 'closed',
    onclick: (e) => { e.preventDefault(); if (unlocked) lockNow(); else openUnlock(); },
  }, icon(unlocked ? 'lock' : 'unlock'), unlocked ? 'Lock now' : 'Unlock');
  // Only the computer running the server can let new devices in.
  const pair = state.me?.local
    ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openPairDialog(); } }, icon('qr'), 'Pair a device')
    : null;

  if (compactNavigation.matches) {
    fill(rail, primary,
      railDisclosure('Libraries', 'film', libraries.length ? libraries : [h('a', { href: '#/settings/libraries' }, 'Manage libraries')]),
      railDisclosure('More', 'gear', [saved, activity, lockEntry, settings, pair]),
    );
  } else {
    fill(rail,
      h('a.brand', { href: '#/' }, h('img', { src: '/icon.svg', alt: '' }), 'Rubicon'),
      primary, saved,
      libraries.length ? h('div.rail-group', 'Libraries') : null,
      libraries, h('div.spacer'), activity, lockEntry, pair, settings,
    );
  }
  markRail(currentRoute().path);
  syncPhoneChrome();
}

function railDisclosure(label, glyph, links) {
  const trigger = h('summary', icon(glyph), label);
  const panel = h('div.rail-menu', {
    onclick(e) {
      if (!e.target.closest('a') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      closeDisclosure(disclosure);
    },
  }, links);
  const disclosure = h('details', {
    onkeydown: dismissDisclosureOnEscape,
    ontoggle() {
      if (disclosure.open) placeRailMenu(disclosure);
    },
  }, trigger, panel);
  return disclosure;
}

function dismissDisclosureOnEscape(e) {
  if (e.key !== 'Escape' || !e.currentTarget.open) return;
  e.stopPropagation();
  closeDisclosure(e.currentTarget);
}

function closeDisclosure(disclosure) {
  disclosure.open = false;
  disclosure.querySelector('summary').focus({ preventScroll: true });
}

function markRail(path) {
  for (const menu of document.querySelectorAll('.rail details[open]')) menu.open = false;
  for (const a of document.querySelectorAll('.rail a[data-path]')) {
    const p = a.dataset.path;
    const on = p === '/' ? path === '/' : path === p || path.startsWith(p + '/');
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

// ---------- Pairing this device ----------
// There are no accounts. The computer running the server is trusted; other browsers pair with its link or code.
function showPairScreen(notice = '') {
  live.stop();
  closeActivePlayer();
  dropView();
  const error = h('p.error-text', { id: 'pair-error', role: 'alert' }, notice);
  const code = h('input.code-input', {
    type: 'text', name: 'code', autocomplete: 'one-time-code', autocapitalize: 'characters', autocorrect: 'off',
    spellcheck: 'false', enterkeyhint: 'go', placeholder: 'ABCD-EFGH', required: true, maxLength: 12,
    'aria-describedby': error.id,
    oninput: () => {
      error.textContent = '';
      code.removeAttribute('aria-invalid');
    },
  });
  const submit = h('button.btn.primary.large', { type: 'submit' }, 'Pair this browser');
  const form = h('form.form', {
    method: 'post', action: '/api/pair/redeem',
    async onsubmit(e) {
      e.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      submit.textContent = 'Pairing…';
      error.textContent = '';
      try {
        await api('/api/pair/redeem', { method: 'POST', body: { code: code.value } });
        await finishPairing(await api('/api/me'));
      } catch (err) {
        if (err.status === 400) code.setAttribute('aria-invalid', 'true');
        error.textContent = err.message;
        code.focus();
      } finally {
        submit.disabled = false;
        submit.textContent = 'Pair this browser';
      }
    },
  },
    h('label.field', 'Pairing code', code),
    error,
    submit,
  );
  document.title = 'Rubicon';
  fill(app,
    h('div.auth',
      h('div.auth-card',
        h('img', { src: '/icon.svg', alt: '', width: 48, height: 48 }),
        h('div', { style: { display: 'grid', gap: '8px' } },
          h('h1', 'Pair this browser'),
          h('p', 'Connect to the computer running Rubicon to watch here.'),
        ),
        h('ol.pair-steps',
          h('li', 'On that computer, choose ', h('strong', 'Pair a device'), ' in Rubicon’s sidebar or tray menu.'),
          h('li', 'Enter the 8-character code below, or open the pairing link in this browser.'),
        ),
        form,
      ),
    ),
  );
  // On phones the keyboard would cover the pairing steps; let the viewer tap the field when ready.
  if (!touchDevice.matches) code.focus();
}

function pairingCodeIn(path) {
  return path.match(/^\/pair\/([0-9A-Za-z-]{6,16})$/)?.[1] ?? null;
}

async function finishPairing(me) {
  if (!touchDevice.matches || store.get('mobileSplashSeen', false)) {
    await start(me);
    toast('This browser is paired');
    return;
  }

  // A browser bookmark or Home Screen shortcut should open the reusable address.
  history.replaceState(null, '', location.pathname);
  state.me = null;
  document.title = 'Rubicon';
  const title = h('h1', { tabIndex: -1 }, 'Pairing complete');
  fill(app, h('div.auth', h('div.auth-card',
    h('img', { src: '/icon.svg', alt: '', width: 48, height: 48 }),
    title,
    h('p', 'Open Rubicon at this address or reuse your permanent pairing link in this browser next time.'),
    h('button.btn.primary.large', { type: 'button', onclick: () => start(me) }, 'Open library'),
    homeShortcutHelp({ atHome: true }),
  )));
  store.set('mobileSplashSeen', true);
  title.focus();
}

/** Arriving from a copied pairing link or a scanned QR code. */
let redeeming = false;
async function redeemPairing(code) {
  if (redeeming) return;
  redeeming = true;
  // Keep the pairing code out of the address bar and history.
  history.replaceState(null, '', location.pathname);
  document.title = 'Rubicon';
  fill(app, h('div.auth', h('div.auth-card',
    h('img', { src: '/icon.svg', alt: '', width: 48, height: 48 }),
    h('h1', { role: 'status' }, 'Pairing…'),
  )));
  try {
    await api('/api/pair/redeem', { method: 'POST', body: { code } });
    await finishPairing(await api('/api/me'));
  } catch (err) {
    showPairScreen(err.message);
  } finally {
    redeeming = false;
  }
}

/** Settles once the rail's library list has loaded. Pages that name a library wait for it. */
let librariesReady = Promise.resolve();

async function start(me) {
  state.me = me;
  fill(app);
  live.start();
  // Load the library list and the first page at the same time rather than one after the other.
  librariesReady = refreshLibraries();
  refreshLock().then(renderRail, () => {});
  render();
  await librariesReady;
}

async function boot() {
  const pairing = pairingCodeIn(currentRoute().path);
  if (pairing) return redeemPairing(pairing);
  try {
    const me = await api('/api/me').catch((err) => {
      if (err.status === 401) return null;
      throw err;
    });
    if (!me) return showPairScreen();
    const savedSplash = store.get('splash', null);
    const shouldSplash = savedSplash !== null
      ? Boolean(savedSplash)
      : !(touchDevice.matches && store.get('mobileSplashSeen', false));
    if (shouldSplash) return showSplash(me);
    await start(me);
  } catch (err) {
    const detail = err instanceof TypeError || /failed to fetch/i.test(err.message || '')
      ? 'Check that Rubicon is running on this computer, then try again.'
      : err.message;
    fill(app, h('div.auth', h('div.auth-card', h('h1', 'Cannot reach the server'), h('p', { role: 'alert' }, detail), h('button.btn', { type: 'button', onclick: boot }, 'Try again'))));
    announce(`Cannot reach the server. ${detail}`, { assertive: true });
  }
}

/**
 * On touch devices the splash is shown once. On desktop it is a privacy screen
 * controlled by Settings → Devices. On the computer running the server, the permanent
 * pairing QR appears so a phone can join before anyone opens the library.
 */
function showSplash(me) {
  document.title = 'Rubicon';
  const enter = h('button.btn.primary.large', { type: 'button', onclick: () => start(me) }, 'Open library');
  const pair = me.local
    ? h('div.splash-pair', { hidden: true },
      h('div.qr-frame'),
      h('p.muted.small', 'Scan to pair a device'),
    )
    : null;
  fill(app,
    h('div.auth.splash',
      h('div.splash-card',
        h('img', { src: '/icon.svg', alt: '', width: 72, height: 72 }),
        h('h1', 'Rubicon'),
        pair,
        enter,
      ),
    ),
  );
  if (touchDevice.matches) store.set('mobileSplashSeen', true);
  enter.focus();
  // Skip the pair POST when /api/me already knows no QR address exists (loopback-only host).
  if (pair && me.canPair) {
    const qr = pair.querySelector('.qr-frame');
    loadPairingQr(qr).then((ok) => {
      if (ok && app.contains(pair)) pair.hidden = false;
    });
  }
}

const touchDevice = matchMedia('(hover: none) and (pointer: coarse)');

// ---------- Shared pieces ----------
export function emptyState(title, text, ...actions) {
  return h('div.empty', h('h2', title), text ? h('p', { style: { margin: 0 } }, text) : null, ...actions);
}

const IMAGE_RETRY_MS = [2000, 6000, 15000];
const LIBRARY_ARTWORK_CONCURRENCY = 2;

function art(src, label, { wide = false, progress = 0, watched = false, badge = null, playable = false, eager = false, animated = false, deferImage } = {}) {
  if (animated && store.get('previews', true) && !store.get('reduceMotion', false) && !reducedMotion.matches) src += '?animated=1&v=2';
  const img = h('img', { alt: '', loading: eager || deferImage ? 'eager' : 'lazy', decoding: 'async' });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  // The server makes a thumbnail the first time it is asked for one, which can take a while on a slow disk
  // with a page full of cards waiting, and a phone drops requests when it locks or switches apps. Try again
  // a few times before settling for the title card. A changed address makes the browser really refetch.
  let tries = 0;
  let retryNumber = 0;
  const retry = () => {
    img.src = `${src}${src.includes('?') ? '&' : '?'}retry=${++retryNumber}`;
  };
  img.addEventListener('error', () => {
    if (tries >= IMAGE_RETRY_MS.length) {
      if (!deferImage) return img.remove();
      tries = 0;
      deferImage(img, retry, { afterRedraw: true });
      return;
    }
    setTimeout(() => {
      if (deferImage) deferImage(img, retry);
      else if (img.isConnected) retry();
    }, IMAGE_RETRY_MS[tries++]);
  });
  if (deferImage) deferImage(img, () => { img.src = src; });
  else img.src = src;
  return h('div.art', { class: wide ? 'wide' : undefined },
    h('div.fallback', label),
    img,
    playable ? h('span.play-hint', { 'aria-hidden': 'true' }, icon('play')) : null,
    watched ? h('span.seen', { title: 'Watched', role: 'img', 'aria-label': 'Watched' }, icon('check')) : null,
    badge ? h('span.badge-count', { title: `${badge} unwatched`, 'aria-label': `${badge} unwatched` }, String(badge)) : null,
    progress > 0 && progress < 1
      ? h('div.bar', { role: 'img', 'aria-label': `${Math.round(progress * 100)}% watched` }, h('i', { style: { width: `${(progress * 100).toFixed(1)}%` } }))
      : null,
  );
}

export function movieCard(m, deferImage, opts) {
  return liveCard(m, (it, defer) => interactiveCard(it, drawMovieCard(it, defer, opts), watchHref), deferImage);
}

function drawMovieCard(m, deferImage, { showRuntime = false } = {}) {
  const meta = [m.year, showRuntime ? runtime(m.duration) : null].filter(Boolean).join(' · ');
  return h('a.card', { href: `#/item/${m.id}` },
    art(m.image, m.title, { progress: m.duration ? m.position / m.duration : 0, watched: m.watched, animated: true, deferImage }),
    h('div.card-title', m.title),
    h('div.card-meta', meta || '\u00a0'),
  );
}

export function seriesCard(s, deferImage) {
  const left = s.episodes - s.watched;
  return interactiveCard(s, h('a.card', { href: `#/series/${s.id}` },
    art(s.image, s.title, { animated: true, watched: left === 0 && s.episodes > 0, badge: left > 0 && s.watched > 0 ? left : null, deferImage }),
    h('div.card-title', s.title),
    h('div.card-meta', [s.year, `${s.episodes} episode${s.episodes === 1 ? '' : 's'}`].filter(Boolean).join(', ')),
  ), watchHref);
}

/** 16:9 card that plays straight away: used for continue watching, next up and episodes. */
export function frameCard(it, opts) {
  return liveCard(it, (x, defer) => interactiveCard(x, drawFrameCard(x, defer, opts), watchHref));
}

function drawFrameCard(it, deferImage, { play = true } = {}) {
  const isEp = it.kind === 'episode';
  const title = isEp ? it.seriesTitle ?? it.title : it.title;
  const meta = isEp ? [episodeCode(it), it.title].filter(Boolean).join('  ') : [it.year, runtime(it.duration)].filter(Boolean).join(', ');
  const left = it.duration && it.position ? `${clock(it.duration - it.position)} left` : null;
  return h('a.card', { href: play ? watchHref(it) : `#/item/${it.id}` },
    art(it.image, title, { wide: true, progress: it.duration ? it.position / it.duration : 0, watched: it.watched, playable: play, animated: true, deferImage }),
    h('div.card-title', title),
    h('div.card-meta', [meta, left].filter(Boolean).join(', ')),
  );
}

function watchHref(it) {
  return `#/watch/${it.id}${it.position && !it.watched ? `?t=${Math.floor(it.position)}` : ''}`;
}

let shelfSeq = 0;
/** A horizontal row of cards with Previous and Next buttons. The row itself stays natively scrollable. */
function shelf(title, link, cards, frames = false, cleanups = null, seeAllName = null) {
  const headingId = `shelf-${++shelfSeq}`;
  const track = h('div.row', { class: frames ? 'frames' : undefined, role: 'list', 'aria-labelledby': headingId });
  // Wrap rather than set role on the card itself, which would hide that it is a link.
  for (const c of cards) track.append(h('div.slot', { role: 'listitem' }, c));
  const prev = h('button.shelf-btn', { type: 'button', 'aria-label': `Previous: ${title}`, disabled: true, onclick: () => page(-1) }, icon('left'));
  const next = h('button.shelf-btn', { type: 'button', 'aria-label': `Next: ${title}`, onclick: () => page(1) }, icon('right'));
  const nav = h('div.shelf-nav', prev, next);

  // Scroll to the first card that is cut off, measured from the cards themselves rather than a fixed width.
  function page(dir) {
    const box = track.getBoundingClientRect();
    const items = [...track.children];
    const target = dir > 0
      ? items.find((c) => c.getBoundingClientRect().right > box.right + 1)
      : items.findLast((c) => c.getBoundingClientRect().left < box.left - 1);
    if (!target) return;
    const r = target.getBoundingClientRect();
    track.scrollBy({ left: dir > 0 ? r.left - box.left : r.right - box.right, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  }

  let frame = 0;
  function sync() {
    frame = 0;
    const max = track.scrollWidth - track.clientWidth;
    const atStart = track.scrollLeft <= 1;
    const atEnd = track.scrollLeft >= max - 1;
    nav.hidden = max <= 1;
    track.classList.toggle('fade-start', !atStart);
    track.classList.toggle('fade-end', !atEnd && max > 1);
    // A button that disables under focus would drop focus to the page; hand it to its partner.
    if (atStart && document.activeElement === prev) next.focus();
    if (atEnd && document.activeElement === next) prev.focus();
    prev.disabled = atStart;
    next.disabled = atEnd;
  }
  const schedule = () => (frame ||= requestAnimationFrame(sync));
  track.addEventListener('scroll', schedule, { passive: true });
  const observer = new ResizeObserver(schedule);
  observer.observe(track);
  cleanups?.push(() => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  });

  return h('section.shelf',
    h('div.shelf-head',
      h('h2', { id: headingId }, title),
      h('div.shelf-tools', link ? h('a.see-all', { href: link, 'aria-label': `See all ${seeAllName || title}` }, 'See all') : null, nav),
    ),
    track,
  );
}

/** A heading over a wrapping grid of cards, laid out like a library page. Used for search results. */
function gridSection(title, cards, frames = false) {
  return h('section.shelf',
    h('div.shelf-head', h('h2', title)),
    h('div.grid', { class: frames ? 'frames' : undefined }, cards),
  );
}

/** The large panel at the top of Home: whatever the viewer is most likely to want next. */
function spotlight(it, eyebrow) {
  if (!it.kind) return drawSpotlight(it, null, eyebrow);
  return liveCard(it, (x, defer) => drawSpotlight(x, defer, eyebrow));
}

function drawSpotlight(it, deferImage, eyebrow) {
  const isEp = it.kind === 'episode';
  const title = isEp ? it.seriesTitle ?? it.title : it.title;
  const sub = !it.kind ? `${it.episodes} episodes` : isEp ? [episodeCode(it), it.title].filter(Boolean).join('  ') : [it.year, runtime(it.duration)].filter(Boolean).join(', ');
  const progress = it.duration && it.position ? Math.min(1, it.position / it.duration) : 0;
  const resume = progress > 0 && !it.watched;
  return h('section.spotlight', { 'aria-label': eyebrow },
    h('div.backdrop', h('img', { src: it.image, alt: '' })),
    h('div.spotlight-info',
      h('div.eyebrow', eyebrow),
      h('h2.spotlight-title', title),
      sub ? h('div.spotlight-sub', sub) : null,
      resume
        ? h('div.spotlight-progress',
            h('div.meter', { role: 'img', 'aria-label': `${Math.round(progress * 100)}% watched` }, h('i', { style: { width: `${(progress * 100).toFixed(1)}%` } })),
            h('span', `${clock(it.duration - it.position)} left`))
        : null,
      h('div.actions',
        it.kind ? h('a.btn.primary.large', { href: watchHref(it) }, icon('play'), resume ? 'Resume' : 'Play') : null,
        h('a.btn.large.glass', { href: !it.kind ? `#/series/${it.id}` : isEp && it.seriesId ? `#/series/${it.seriesId}` : `#/item/${it.id}` }, icon('info'), isEp ? 'Show details' : 'Details'),
      ),
    ),
    h('a.spotlight-art', { href: it.kind ? watchHref(it) : `#/series/${it.id}`, tabIndex: -1, 'aria-hidden': 'true' }, art(it.image, title, { wide: true, playable: true, eager: true, deferImage })),
  );
}

/** Stands for the photo viewer in the route table; render() opens the viewer over the page instead. */
function photoView() {}
/** Stands for the 3D model viewer, which render() opens over the page in the same way. */
function modelView() {}

// ---------- Home ----------
async function watchlistView() {
  const el = h('div');
  let titles = await savedTitles();
  const draw = () => fill(el, h('div.page-head', h('h1', 'Watchlist')),
    titles.length ? h('div.grid', titles.map(x => x.kind ? movieCard(x) : seriesCard(x)))
      : emptyState('Save something for later', 'Open the ••• menu on a title to add it to this device’s watchlist.', h('a.btn', { href: '#/' }, 'Browse Home')));
  draw();
  const refresh = async () => {
    try {
      titles = await savedTitles();
      if (el.isConnected) draw();
    } catch (error) { toast(error.message); }
  };
  const changes = onStateChange(titles.filter(x => x.kind), refresh);
  window.addEventListener('watchlistchange', refresh);
  return { el, onWatch: changes.handle, cleanup() {
    changes.cancel();
    window.removeEventListener('watchlistchange', refresh);
  } };
}

async function homeView() {
  const el = h('div');
  const data = await api('/api/home');
  let cleanups = drawHome(el, data);
  const changes = onStateChange(data.continueWatching, async () => {
    const fresh = await api('/api/home').catch(() => null);
    if (!fresh || !el.isConnected) return;
    // Put every shelf back where it was scrolled to.
    const tracks = () => [...el.querySelectorAll('.shelf')].map((x) => [x.querySelector('h2').textContent, x.querySelector('.row')]);
    const scrolled = new Map(tracks().map(([name, track]) => [name, track.scrollLeft]));
    const focused = el.contains(document.activeElement) ? document.activeElement.getAttribute('href')?.split('?')[0] : null;
    cleanups.forEach((fn) => fn());
    el.replaceChildren();
    cleanups = drawHome(el, fresh);
    for (const [name, track] of tracks()) if (scrolled.get(name)) track.scrollLeft = scrolled.get(name);
    if (focused) [...el.querySelectorAll('a')].find((x) => x.getAttribute('href').split('?')[0] === focused)?.focus({ preventScroll: true });
  });
  return {
    el,
    onWatch: changes.handle,
    cleanup() {
      changes.cancel();
      cleanups.forEach((fn) => fn());
    },
  };
}

/** Fills `el` with the Home page. Returns what to call before it is removed or drawn again. */
function drawHome(el, data) {
  const cleanups = [];

  // Phone nav already says Home; keep an h1 for assistive tech. Desktop keeps a visible title when there is no spotlight.
  const homeTitle = (featured) => (compactNavigation.matches || featured
    ? h('h1.visually-hidden', 'Home')
    : h('div.page-head', h('h1', 'Home')));

  // `recent` has an entry for every library, so this doesn't need to wait for the library list.
  if (!data.recent.length) {
    el.append(
      homeTitle(false),
      emptyState('Add your first library', 'Point the server at a folder of movies, TV shows, photos or 3D models and it will index them.', h('a.btn.primary', { href: '#/settings/libraries' }, icon('plus'), 'Add a library')),
    );
    return cleanups;
  }

  const featured = data.continueWatching[0] ? [data.continueWatching[0], 'Continue watching'] : data.nextUp[0] ? [data.nextUp[0], 'Next up'] : null;
  // Photos and 3D model libraries have their own shelf but never fill the spotlight, which plays things.
  const choices = data.recent.flatMap(r => r.items || r.series || []);
  el.append(homeTitle(featured || choices.length));
  if (featured) el.append(spotlight(...featured));
  else if (choices.length) {
    let index = 0;
    let hero = spotlight(choices[index], 'Featured');
    el.append(hero);
    if (choices.length > 1 && !reducedMotion.matches && !store.get('reduceMotion', false)) {
      let paused = false;
      const pause = h('button.btn.rotate', { type: 'button', onclick() {
        paused = !paused;
        pause.textContent = paused ? 'Resume rotation' : 'Pause rotation';
      } }, 'Pause rotation');
      el.append(pause);
      const timer = setInterval(() => {
        if (paused || document.hidden || hero.matches(':focus-within, :hover') || !hero.isConnected) return;
        index = (index + 1) % choices.length;
        const next = spotlight(choices[index], 'Featured');
        hero.replaceWith(next);
        hero = next;
      }, 12000);
      cleanups.push(() => clearInterval(timer));
    }
  }
  if (choices.length) el.append(h('div.home-tools',
    h('a.btn', { href: '#/watchlist' }, icon('list'), 'Watchlist'),
    h('button.btn', { type: 'button', onclick: async () => {
      try {
        const pick = await api('/api/surprise');
        if (pick && el.isConnected) location.hash = watchHref(pick);
      } catch (error) { toast(error.message); }
    } }, icon('shuffle'), 'Surprise me')));
  const shelves = new Map();

  // The featured item is already on screen in the spotlight, so leave it out of its shelf.
  const rest = (list) => list.filter((x) => x !== featured?.[0]);
  if (rest(data.continueWatching).length) shelves.set('continue', shelf('Continue watching', null, rest(data.continueWatching).map((x) => frameCard(x)), true, cleanups));
  if (rest(data.nextUp).length) shelves.set('next', shelf('Next up', null, rest(data.nextUp).map((x) => frameCard(x)), true, cleanups));
  for (const r of data.recent) {
    if (r.photos) {
      if (r.photos.length) shelves.set(String(r.library.id), shelf(`Recently added to ${r.library.name}`, `#/photos/${r.library.id}`, r.photos.map(photoCard), false, cleanups, r.library.name));
      continue;
    }
    if (r.models) {
      if (r.models.length) shelves.set(String(r.library.id), shelf(`Recently added to ${r.library.name}`, `#/models/${r.library.id}`, r.models.map(modelCard), false, cleanups, r.library.name));
      continue;
    }
    const cards = r.items ? r.items.map((item) => movieCard(item)) : r.series.map((series) => seriesCard(series));
    if (!cards.length) continue;
    shelves.set(String(r.library.id), shelf(`Recently added to ${r.library.name}`, `#/library/${r.library.id}?sort=added`, cards, false, cleanups, r.library.name));
  }
  const order = [...new Set([...store.get('shelves', []), ...shelves.keys()])].filter(k => shelves.has(k));
  const arrange = () => {
    for (const [i, key] of order.entries()) {
      const section = shelves.get(key);
      el.append(section);
      const move = section.querySelector('.move-shelf');
      if (move) move.hidden = i === 0;
    }
  };
  for (const [key, section] of shelves) {
    const title = section.querySelector('h2').textContent;
    section.querySelector('.shelf-tools').prepend(h('button.shelf-btn.move-shelf', {
      type: 'button', title: 'Move up', 'aria-label': 'Move up ' + title, onclick() {
        const i = order.indexOf(key);
        if (i < 1) return;
        order.splice(i, 1);
        order.splice(i - 1, 0, key);
        store.set('shelves', order);
        arrange();
        section.scrollIntoView({ block: 'nearest' });
        announce(title + ' moved up');
      },
    }, '↑'));
  }
  arrange();
  if (!featured && !el.querySelector('.shelf')) {
    el.append(emptyState('Your libraries are empty', 'Scanning may still be running. Check Settings → Libraries for progress.', h('a.btn', { href: '#/settings/libraries' }, 'Open libraries')));
  }
  return cleanups;
}

// ---------- Library ----------
/**
 * Sort options for library pages. `dir` is the natural direction and `orders` names both directions,
 * natural first. Titles without the value (no year, never watched) go last either way. `shuffle` sorts
 * have no direction. The server accepts the same keys (MOVIE_SORTS and SERIES_SORTS in api.ts).
 */
const NEWEST = ['Newest first', 'Oldest first'];
const TITLE_SORT = { key: 'title', label: 'Title', dir: 'asc', orders: ['A to Z', 'Z to A'] };
const RANDOM_SORT = { key: 'random', label: 'Random', shuffle: true };
const LIBRARY_SORTS = {
  movies: [
    TITLE_SORT,
    { key: 'added', label: 'Date added', dir: 'desc', orders: NEWEST, value: (x) => x.addedAt, tie: (x) => x.id },
    { key: 'year', label: 'Release year', dir: 'desc', orders: NEWEST, value: (x) => x.year },
    { key: 'watched', label: 'Last watched', dir: 'desc', orders: ['Most recent first', 'Least recent first'], value: (x) => x.lastWatchedAt },
    { key: 'duration', label: 'Runtime', dir: 'desc', orders: ['Longest first', 'Shortest first'], value: (x) => x.duration },
    { key: 'resolution', label: 'Resolution', dir: 'desc', orders: ['Highest first', 'Lowest first'], value: (x) => x.height },
    { key: 'size', label: 'File size', dir: 'desc', orders: ['Largest first', 'Smallest first'], value: (x) => x.size },
    RANDOM_SORT,
  ],
  shows: [
    TITLE_SORT,
    { key: 'added', label: 'Date added', dir: 'desc', orders: NEWEST, value: (x) => x.addedAt },
    { key: 'year', label: 'Release year', dir: 'desc', orders: NEWEST, value: (x) => x.year },
    { key: 'watched', label: 'Last watched', dir: 'desc', orders: ['Most recent first', 'Least recent first'], value: (x) => x.lastWatchedAt },
    { key: 'episodes', label: 'Episode count', dir: 'desc', orders: ['Most first', 'Fewest first'], value: (x) => x.episodes },
    { key: 'unwatched', label: 'Episodes left', dir: 'desc', orders: ['Most first', 'Fewest first'], value: (x) => x.episodes - x.watched },
    RANDOM_SORT,
  ],
};

// Keep a shuffle while navigating to a title and back within the same tab.
const shuffleOrders = new Map();
const randomWord = new Uint32Array(1);
function randomIndex(length) {
  const limit = 2 ** 32 - (2 ** 32 % length);
  do {
    crypto.getRandomValues(randomWord);
  } while (randomWord[0] >= limit);
  return randomWord[0] % length;
}

function shuffleEntries(entries, key) {
  const previous = shuffleOrders.get(key);
  const result = entries.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  if (previous) {
    // New titles go at the end. Existing titles keep their relative order.
    result.sort((a, b) => (previous.get(a.x.id) ?? Infinity) - (previous.get(b.x.id) ?? Infinity));
  }
  shuffleOrders.delete(key);
  shuffleOrders.set(key, new Map(result.map(({ x }, i) => [x.id, i])));
  if (shuffleOrders.size > 20) shuffleOrders.delete(shuffleOrders.keys().next().value);
  return result;
}

const newShuffle = () => [...crypto.getRandomValues(new Uint32Array(4))].map((n) => n.toString(16).padStart(8, '0')).join('');

/** Entries carry `rank`, their place in title order, which also breaks ties. */
function sortEntries(entries, spec, dir, seed) {
  if (spec.shuffle) return shuffleEntries(entries, seed);
  const sign = dir === 'asc' ? 1 : -1;
  return entries.toSorted((a, b) => {
    if (!spec.value) return sign * (a.rank - b.rank);
    const va = spec.value(a.x);
    const vb = spec.value(b.x);
    if ((va == null) !== (vb == null)) return va == null ? 1 : -1;
    if (va != null && va !== vb) return sign * (va - vb);
    const t = spec.tie ? spec.tie(a.x) - spec.tie(b.x) : 0;
    return t ? sign * t : a.rank - b.rank;
  });
}

/** Put `nodes` in `container` in this order, moving existing elements rather than recreating them. */
function reorder(container, nodes) {
  const keep = new Set(nodes);
  for (const el of [...container.children]) if (!keep.has(el)) el.remove();
  // moveBefore keeps focus and loaded images untouched; it only works within a page that is on screen.
  const canMove = typeof container.moveBefore === 'function' && container.isConnected;
  for (const n of nodes) {
    if (canMove && n.parentNode === container) container.moveBefore(n, null);
    else container.append(n);
  }
}

async function libraryView({ params, query }) {
  // Always fetched in title order. Sorting happens here, so changing it is instant and needs no reload.
  const [data] = await Promise.all([api(`/api/libraries/${params[0]}`), prefs.load()]);
  if (data.library.type === 'photos') return photosLibraryView(data);
  if (data.library.type === 'models') return modelsLibraryView(data);
  const lib = data.library;
  const isMovies = lib.type === 'movies';
  const sorts = LIBRARY_SORTS[lib.type];
  // A sort in the address (a "See all" link, or Back to this page) wins; otherwise use the last one chosen here.
  const sortKey = `sort.${lib.id}`;
  const saved = prefs.get(sortKey, null);
  const wanted = ['sort', 'order', 'seed'].some((k) => query.has(k))
    ? { sort: query.get('sort'), order: query.get('order') }
    : saved && typeof saved === 'object' ? saved : {};
  let spec = sorts.find((s) => s.key === wanted.sort) ?? sorts[0];
  let dir = ['asc', 'desc'].includes(wanted.order) ? wanted.order : spec.dir;
  const requestedShuffle = query.get('seed');
  let seed = shuffleOrders.has(`${lib.id}:${requestedShuffle}`) ? requestedShuffle : newShuffle();

  // Start requests and retries as cards approach the viewport. Keep exhausted retries available for the next redraw.
  const pendingImages = new WeakMap();
  const failedImages = new Map();
  const nearbyImages = new Set();
  const loadingImages = new Set();
  let active = true;

  // A shuffle can expose a fresh batch of uncached artwork. Leave connections free for navigation
  // and playback even while the server is still generating thumbnails.
  const loadNearbyImages = () => {
    if (!active) return;
    for (const img of nearbyImages) {
      if (loadingImages.size >= LIBRARY_ARTWORK_CONCURRENCY) break;
      nearbyImages.delete(img);
      if (!img.isConnected) continue;
      const load = pendingImages.get(img);
      if (!load) continue;
      artworkObserver.unobserve(img);
      pendingImages.delete(img);
      loadingImages.add(img);
      const finish = () => {
        img.removeEventListener('load', finish);
        img.removeEventListener('error', finish);
        loadingImages.delete(img);
        loadNearbyImages();
      };
      img.addEventListener('load', finish);
      img.addEventListener('error', finish);
      load();
    }
  };
  const artworkObserver = new IntersectionObserver((changes) => {
    for (const { target, isIntersecting } of changes) {
      if (isIntersecting && pendingImages.has(target)) nearbyImages.add(target);
      else nearbyImages.delete(target);
    }
    loadNearbyImages();
  }, { rootMargin: '300px 0px' });
  const deferImage = (img, load, { afterRedraw = false } = {}) => {
    if (!active) return;
    if (afterRedraw) {
      failedImages.set(img, load);
      return;
    }
    pendingImages.set(img, load);
    artworkObserver.observe(img);
  };

  const buildCard = isMovies ? (m) => movieCard(m, deferImage, { showRuntime: true }) : (show) => seriesCard(show, deferImage);
  const nodeFor = (entry) => (entry.node ??= buildCard(entry.x));
  const entries = (data.items ?? data.series).map((x, rank) => ({
    x, rank, title: [x.title, x.originalTitle].filter(Boolean).join('\n').toLowerCase(),
  }));
  let sorted = sortEntries(entries, spec, dir, `${lib.id}:${seed}`);

  const grid = h('div.grid');
  const count = h('div.sub');
  const noun = (n) => (isMovies ? (n === 1 ? 'movie' : 'movies') : n === 1 ? 'show' : 'shows');
  /** Cap how many titles land in the DOM at once so a big folder does not become an endless scroll wall. */
  const PAGE = 20;
  let visible = PAGE;
  const filter = h('input', { type: 'search', placeholder: `Filter ${lib.name}`, 'aria-label': `Filter ${lib.name}`, enterKeyHint: 'search' });
  const facets = libraryTools(lib, entries, grid, () => {
    visible = PAGE;
    const n = draw();
    announce(`${n} ${noun(n)}`);
  });
  const noMatches = emptyState(
    'No matches',
    'Clear the filter to see the whole library.',
    h('button.btn', {
      type: 'button',
      onclick() {
        facets.clear();
        filter.value = '';
        filter.dispatchEvent(new Event('input'));
        filter.focus();
      },
    }, 'Clear filter'),
  );
  noMatches.hidden = true;
  const more = h('button.btn.library-more', {
    type: 'button',
    hidden: true,
    onclick() {
      visible += PAGE;
      const n = draw();
      announce(`${Math.min(visible, n)} of ${n} ${noun(n)}`);
    },
  });
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const matched = sorted.filter(e => facets.matches(e) && e.title.includes(q));
    const shown = matched.slice(0, visible);
    reorder(grid, shown.map(nodeFor));
    noMatches.hidden = !entries.length || matched.length > 0;
    grid.hidden = entries.length > 0 && matched.length === 0;
    const remaining = matched.length - shown.length;
    more.hidden = remaining <= 0;
    more.textContent = remaining > 0
      ? `Show more (${Math.min(PAGE, remaining)} of ${remaining} left)`
      : '';
    for (const [img, load] of failedImages) {
      if (!grid.contains(img)) continue;
      failedImages.delete(img);
      deferImage(img, load);
    }
    count.textContent = matched.length > shown.length
      ? `${shown.length} of ${matched.length} ${noun(matched.length)}`
      : `${matched.length} ${noun(matched.length)}`;
    return matched.length;
  };
  let filterFrame = 0;
  let filterAnnounce = 0;
  filter.addEventListener('input', () => {
    visible = PAGE;
    cancelAnimationFrame(filterFrame);
    filterFrame = requestAnimationFrame(draw);
    clearTimeout(filterAnnounce);
    filterAnnounce = setTimeout(() => {
      const q = filter.value.trim().toLowerCase();
      const n = sorted.filter(e => facets.matches(e) && e.title.includes(q)).length;
      announce(q ? (n ? `${n} ${noun(n)}` : 'No matches') : `${n} ${noun(n)}`);
    }, 200);
  });

  const sortBy = h('select', { 'aria-label': 'Sort by' }, sorts.map((s) => h('option', { value: s.key, selected: s === spec }, s.label)));
  const order = h('select', { 'aria-label': 'Order' });
  // A random order has no direction, so the order menu gives way to a shuffle control.
  const reshuffle = h('button.btn', {
    type: 'button',
    title: 'New random order',
    'aria-label': 'New random order',
    onclick() {
      seed = newShuffle();
      resort({ fromTop: true });
    },
  }, icon('shuffle'), 'Shuffle');
  const fillOrder = () => {
    order.hidden = !!spec.shuffle;
    reshuffle.hidden = !spec.shuffle;
    if (spec.shuffle) return;
    const dirs = spec.dir === 'asc' ? ['asc', 'desc'] : ['desc', 'asc'];
    fill(order, dirs.map((d, i) => h('option', { value: d, selected: d === dir }, spec.orders[i])));
  };
  const resort = ({ fromTop = false } = {}) => {
    sorted = sortEntries(entries, spec, dir, `${lib.id}:${seed}`);
    visible = PAGE;
    const n = draw();
    // Keep the choice in the address, so going back to this page restores it. replaceState doesn't reload the page.
    const qs = new URLSearchParams();
    if (spec !== sorts[0]) qs.set('sort', spec.key);
    if (spec.shuffle) qs.set('seed', String(seed));
    else if (dir !== spec.dir) qs.set('order', dir);
    updateEntry(fromTop ? { scrollY: 0 } : {}, `#/library/${lib.id}${qs.toString() ? `?${qs}` : ''}`);
    prefs.set(sortKey, { sort: spec.key, order: spec.shuffle ? undefined : dir });
    if (fromTop) {
      if (entryIdx >= 0) scrollByIdx.set(entryIdx, 0);
      window.scrollTo(0, 0);
    }
    announce(spec.shuffle
      ? `Shuffled, ${n} ${noun(n)}`
      : `Sorted by ${spec.label.toLowerCase()}, ${spec.orders[dir === spec.dir ? 0 : 1].toLowerCase()}, ${n} ${noun(n)}`);
  };
  sortBy.addEventListener('change', () => {
    spec = sorts.find((s) => s.key === sortBy.value) ?? sorts[0];
    dir = spec.dir;
    if (spec.shuffle) seed = newShuffle();
    fillOrder();
    resort({ fromTop: !!spec.shuffle });
  });
  order.addEventListener('change', () => {
    dir = order.value;
    resort();
  });
  fillOrder();
  draw();
  // Identify this shuffle so returning from a title keeps the browsing order.
  if (spec.shuffle && query.get('seed') !== String(seed)) {
    updateEntry({}, `#/library/${lib.id}?sort=${encodeURIComponent(spec.key)}&seed=${seed}`);
  }

  const el = h('div',
    h('div.page-head',
      h('div', h('h1', lib.name), count),
      h('div.toolbar',
        h('label.search-field.compact', icon('search'), filter), sortBy, order, reshuffle,
      ),
    ),
    entries.length
      ? [facets.tools, h('div.library-results', h('div.library-content', grid, more, noMatches), facets.index)]
      : emptyState('This library is empty', lib.lastScanAt ? 'No videos were found in its folders.' : 'The first scan has not finished yet.', h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')),
  );
  // Shows count their episodes, which only the server knows.
  const changes = onStateChange([], async () => {
    const fresh = await api(`/api/libraries/${lib.id}`).catch(() => null);
    if (!fresh?.series || !active) return;
    const byId = new Map(fresh.series.map((x) => [x.id, x]));
    for (const e of entries) {
      const x = byId.get(e.x.id);
      if (!x || (x.watched === e.x.watched && x.episodes === e.x.episodes && x.lastWatchedAt === e.x.lastWatchedAt)) continue;
      Object.assign(e.x, x);
      e.node = null;
    }
    draw();
  });
  const onWatch = (items) => {
    if (!isMovies) return changes.handle(items);
    const byId = new Map(items.map((c) => [c.itemId, c]));
    let membershipChanged = false;
    for (const e of entries) {
      const change = byId.get(e.x.id);
      if (!change) continue;
      // Visible cards have already received this change through redrawCards.
      applyChange(e.x, change);
      if (!e.node?.isConnected) e.node = null;
      if (facets.filteringStatus() && facets.matches(e) !== !!e.node?.isConnected) membershipChanged = true;
    }
    if (membershipChanged) draw();
  };
  return { el, onWatch, cleanup() {
    active = false;
    changes.cancel();
    cancelAnimationFrame(filterFrame);
    clearTimeout(filterAnnounce);
    artworkObserver.disconnect();
    for (const img of loadingImages) img.removeAttribute('src');
    loadingImages.clear();
    nearbyImages.clear();
    failedImages.clear();
  } };
}

// ---------- Series ----------
async function seriesView({ params, query }) {
  const [data, upscale] = await Promise.all([
    api(`/api/series/${params[0]}`),
    api('/api/upscale').catch(() => null),
    librariesReady.catch(() => {}),
  ]);
  const s = data.series;
  const seasons = [...new Set(data.episodes.map((e) => e.season))];
  let current = query.has('season') ? Number(query.get('season')) : (data.nextUp?.season ?? seasons[0]);
  if (!seasons.includes(current)) current = seasons[0];

  const list = h('div.episodes');
  const tabs = h('div.seasons', { role: 'group', 'aria-label': 'Seasons' });
  const drawSeason = () => {
    fill(tabs, 
      ...seasons.map((n) =>
        h('button', {
          type: 'button',
          'aria-pressed': String(n === current),
          onclick: () => {
            if (n === current) return;
            current = n;
            drawSeason();
            updateEntry({}, `#/series/${s.id}?season=${encodeURIComponent(n)}`);
            announce(seasonName(n));
          },
        }, seasonName(n)),
      ),
    );
    fill(list, ...data.episodes.filter((e) => e.season === current).map((e) => episodeRow(e, () => refresh())));
  };
  const refresh = async () => {
    const fresh = await api(`/api/series/${s.id}`);
    data.episodes = fresh.episodes;
    data.nextUp = fresh.nextUp;
    keepFocus(list, drawSeason);
    keepFocus(actions, drawActions);
  };

  const actions = h('div.actions');
  const drawActions = () => {
    const n = data.nextUp;
    const allWatched = data.episodes.every((e) => e.watched);
    fill(actions,
      n
        ? h('a.btn.primary', { href: `#/watch/${n.id}${n.position ? `?t=${Math.floor(n.position)}` : ''}` }, icon('play'),
            `${n.position ? 'Resume' : 'Play'} ${episodeCode(n)}`.trim())
        : null,
      saveButton(s),
      n && upscale?.available && n.height && n.height < 1080 ? upscaleToggle(upscale) : null,
      lockButton({ series: s.id }, 'show'),
      h('button.btn', {
        type: 'button',
        async onclick() {
          try {
            await api(`/api/series/${s.id}/watched`, { method: 'POST', body: { watched: !allWatched } });
            toast(allWatched ? 'Marked as unwatched' : 'Marked as watched');
            refresh();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      }, icon('check'), allWatched ? 'Mark unwatched' : 'Mark all watched'),
    );
  };
  drawSeason();
  drawActions();

  const watchedCount = data.episodes.filter((e) => e.watched).length;
  const el = h('div',
    h('section.title-page',
      h('div.backdrop', h('img', { src: s.image, alt: '' })),
      backButton(`/library/${s.libraryId}`),
      h('div.title-layout',
        art(s.image, s.title),
        h('div.title-info',
          h('a.crumb', { href: `#/library/${s.libraryId}` }, libraryName(s.libraryId, s.libraryName)),
          h('h1', s.title),
          s.originalTitle ? h('p.original-title', { lang: '' }, s.originalTitle) : null,
          h('div.facts',
            s.year ? h('span', String(s.year)) : null,
            h('span', `${seasons.length} season${seasons.length === 1 ? '' : 's'}`),
            h('span', `${data.episodes.length} episodes`),
            watchedCount ? h('span', `${watchedCount} watched`) : null,
          ),
          actions,
        ),
      ),
    ),
    seasons.length > 1 ? tabs : null,
    list,
  );
  const changes = onStateChange(data.episodes, () => el.isConnected && refresh().catch(() => {}));
  return {
    el,
    onWatch(items) {
      const next = items.find((c) => c.itemId === data.nextUp?.id);
      if (next) {
        applyChange(data.nextUp, next);
        keepFocus(actions, drawActions);
      }
      const ids = new Set(data.episodes.map((e) => e.id));
      const here = items.filter((c) => ids.has(c.itemId));
      // Episodes of the other seasons aren't on the page for redrawCards to find.
      for (const c of here) applyChange(data.episodes.find((e) => e.id === c.itemId), c);
      changes.handle(here);
    },
    cleanup: changes.cancel,
  };
}

function seasonName(n) {
  if (n === 0) return 'Specials';
  if (n === null || n === undefined) return 'Other';
  return `Season ${n}`;
}

function episodeRow(e, onChange) {
  return liveCard(e, (x, defer) => drawEpisodeRow(x, defer, onChange));
}

function drawEpisodeRow(e, deferImage, onChange) {
  const watching = e.position > 0 && !e.watched;
  const detailsHref = `#/item/${e.id}`;
  const watchedAction = e.watched ? 'Mark unwatched' : 'Mark watched';
  const code = episodeCode(e);
  const rest = [runtime(e.duration), watching ? `${clock(e.duration - e.position)} left` : null].filter(Boolean).join(', ');
  // Desktop already shows the episode number in `.num`; keep S01E01 only in the phone layout where that column is hidden.
  const episodeInfo = () => [
    h('div.ep-title', e.title),
    h('div.muted.small',
      code ? h('span.ep-code', rest ? `${code}, ` : code) : null,
      rest,
    ),
  ];
  const setWatched = async () => {
    try {
      await api(`/api/items/${e.id}/watched`, { method: 'POST', body: { watched: !e.watched } });
      onChange();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  const toggle = h('button.icon-btn', {
    type: 'button',
    title: watchedAction,
    'aria-label': `${watchedAction}: ${e.title}`,
    style: { color: e.watched ? 'var(--lamp)' : 'var(--dim)' },
    onclick: setWatched,
  }, icon('check'));
  return h('div.episode',
    h('div.num', e.episode ?? '–'),
    h('a.ep-play', { href: watchHref(e), 'aria-label': `${watching ? 'Resume' : 'Play'} ${e.title}` },
      art(e.image, episodeCode(e) || e.title, { wide: true, progress: e.duration ? e.position / e.duration : 0, watched: e.watched, playable: true, deferImage }),
      h('div.ep-compact-info', episodeInfo()),
    ),
    h('a.ep-details', { href: detailsHref }, episodeInfo()),
    h('details.ep-options', { onkeydown: dismissDisclosureOnEscape },
      h('summary', { 'aria-label': `Options for ${e.title}` }, icon('gear')),
      h('div.ep-menu',
        h('a', { href: detailsHref }, 'Episode details'),
        h('button', { type: 'button', onclick: setWatched }, watchedAction),
      ),
    ),
    toggle,
  );
}

/**
 * Back, for title pages. iPhone has no back button, and a home-screen app has no browser toolbar either, so
 * the page needs its own. It goes back through history, so the page before comes back scrolled to where it
 * was. Opened from a link or bookmark, it goes up to `fallback` instead of leaving the app.
 */
function backButton(fallback) {
  return h('button.btn.glass.page-back', {
    type: 'button',
    onclick: () => (canGoBack() ? history.back() : go(fallback, { replace: true })),
  }, icon('back'), 'Back');
}

function libraryName(id, fromApi = null) {
  return fromApi || state.libraries.find((l) => l.id === id)?.name || 'Library';
}

function upscaleToggle(upscaleState) {
  const input = h('input', {
    type: 'checkbox',
    checked: upscaleState.enabled,
    async onchange() {
      const next = input.checked;
      input.disabled = true;
      try {
        await api('/api/settings', { method: 'PUT', body: { upscale: next } });
        upscaleState.enabled = next;
      } catch (err) {
        input.checked = !next;
        toast(err.message, 'error');
      } finally {
        input.disabled = false;
      }
    },
  });
  return h('label.check', input, 'Upscale to 1080p');
}

// ---------- Item ----------
async function itemView({ params }) {
  const [it, upscale] = await Promise.all([
    api(`/api/items/${params[0]}`),
    api('/api/upscale').catch(() => null),
    librariesReady.catch(() => {}),
  ]);
  const m = it.media;
  const isEp = it.kind === 'episode';
  const canUpscale = !!(upscale?.available && m.video?.width && m.video?.height && m.video.width < 1920 && m.video.height < 1080);
  const actions = h('div.actions');
  const facts = h('div.facts');
  /** Everything that depends on how much has been watched. */
  function drawState() {
    const watchBtn = h('button.btn', {
      type: 'button',
      async onclick() {
        const watched = !it.watched;
        try {
          await api(`/api/items/${it.id}/watched`, { method: 'POST', body: { watched } });
          toast(watched ? 'Marked as watched' : 'Marked as unwatched');
          applyChange(it, { resume: 0, watched, updatedAt: null });
          keepFocus(actions, drawState);
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    }, icon('check'), it.watched ? 'Mark unwatched' : 'Mark watched');
    const resume = it.position > 0 && !it.watched;
    fill(actions,
      resume ? h('a.btn.primary', { href: `#/watch/${it.id}?t=${Math.floor(it.position)}` }, icon('play'), `Resume from ${clock(it.position)}`) : null,
      h(resume ? 'a.btn' : 'a.btn.primary', { href: `#/watch/${it.id}` }, icon('play'), resume ? 'Play from start' : 'Play'),
      canUpscale ? upscaleToggle(upscale) : null,
      saveButton(it), watchBtn,
      isEp ? null : lockButton({ item: it.id }, 'movie'),
    );
    fill(facts,
      it.year ? h('span', String(it.year)) : null,
      runtime(it.duration) ? h('span', runtime(it.duration)) : null,
      resolutionLabel(m.video?.height) ? h('span', resolutionLabel(m.video?.height)) : null,
      it.watched ? h('span', 'Watched') : null,
    );
  }
  drawState();

  const audio = m.audio.map((a) => [languageName(a.language), a.title, a.codec?.toUpperCase(), a.channels ? channels(a.channels) : null].filter(Boolean).join(', '));
  const subs = m.subtitles.map((s) => [languageName(s.language) ?? 'Unknown', s.title, s.forced ? 'forced' : null, s.external ? 'file' : null, s.kind === 'bitmap' ? 'picture' : null].filter(Boolean).join(', '));
  const el = h('div',
    h('section.title-page',
      h('div.backdrop', h('img', { src: it.image, alt: '' })),
      backButton(isEp && it.seriesId ? `/series/${it.seriesId}` : `/library/${it.libraryId}`),
      h('div.title-layout', { class: isEp ? 'wide-art' : undefined },
        art(it.image, it.title, { wide: isEp }),
        h('div.title-info',
          isEp
            ? h('a.crumb', { href: `#/series/${it.seriesId}?season=${it.season ?? ''}` }, [it.seriesTitle, episodeCode(it)].filter(Boolean).join('  '))
            : h('a.crumb', { href: `#/library/${it.libraryId}` }, libraryName(it.libraryId, it.libraryName)),
          h('h1', it.title),
          it.originalTitle ? h('p.original-title', { lang: '' }, it.originalTitle) : null,
          facts,
          actions,
          isEp && (it.previous || it.next)
            ? h('div.ep-nav.muted.small',
                it.previous ? h('a', { href: `#/item/${it.previous.id}` }, `Previous: ${episodeCode(it.previous)} ${it.previous.title}`) : null,
                it.next ? h('a', { href: `#/item/${it.next.id}` }, `Next: ${episodeCode(it.next)} ${it.next.title}`) : null,
              )
            : null,
        ),
      ),
    ),
    h('section.tech',
      h('h2', 'File details'),
      h('dl',
        h('dt', 'File'), h('dd', it.path ?? it.fileName ?? 'Unknown'),
        h('dt', 'Size'), h('dd', bytes(m.size)),
        h('dt', 'Video'), h('dd', m.video ? videoDetail(m.video) : 'None'),
        h('dt', 'Audio'), h('dd', audio.length ? audio.join(' / ') : 'None'),
        h('dt', 'Subtitles'), h('dd', subs.length ? subs.join(' / ') : 'None'),
      ),
    ),
  );
  return {
    el,
    onWatch(items) {
      const change = items.find((c) => c.itemId === it.id);
      if (!change || (change.resume === it.position && !!change.watched === it.watched)) return;
      applyChange(it, change);
      keepFocus(actions, drawState);
    },
  };
}

/** Codec, size, and the bit depth / chroma that force a re-encode when browsers only decode 8-bit 4:2:0. */
function videoDetail(v) {
  const bits = v.pixFmt?.includes('10') || /\b10\b/.test(v.profile || '') ? '10-bit' : null;
  const chroma = /444/.test(v.pixFmt || '') || /4:4:4/.test(v.profile || '') ? '4:4:4'
    : /422/.test(v.pixFmt || '') || /4:2:2/.test(v.profile || '') ? '4:2:2'
    : null;
  return [v.codec?.toUpperCase(), v.width && `${v.width}×${v.height}`, bits, chroma].filter(Boolean).join(', ');
}

function channels(n) {
  return { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[n] ?? `${n} ch`;
}

// ---------- Search ----------
async function searchView({ query }) {
  const files = query.get('mode') === 'files';
  const heading = h('div.page-head', h('h1', 'Search'));
  const tabs = h('nav.tabs', { 'aria-label': 'Search type' },
    h('a', { href: '#/search', 'aria-current': files ? undefined : 'page' }, 'Titles'),
    h('a', { href: '#/search?mode=files', 'aria-current': files ? 'page' : undefined }, 'Files & folders'),
  );
  if (files) {
    const browser = storageBrowser({ libraries: state.libraries });
    return { el: h('div.storage-page', heading, tabs, browser.el), cleanup: browser.cleanup };
  }
  const q = query.get('q') ?? '';
  // Autofocus opens the keyboard on phones and covers the first results; let the viewer tap when ready.
  const input = h('input', {
    type: 'search', value: q, placeholder: 'Movies, shows or episodes', 'aria-label': 'Search',
    autofocus: touchDevice.matches ? undefined : true, enterKeyHint: 'search',
  });
  const results = h('div');
  const hint = () => h('p.muted.search-hint', 'Search by title across every library.');
  let timer;
  const run = async () => {
    const term = input.value.trim();
    updateEntry({}, `#/search${term ? `?q=${encodeURIComponent(term)}` : ''}`);
    if (!term) return fill(results, hint());
    let data;
    try {
      data = await api(`/api/search?q=${encodeURIComponent(term)}`);
    } catch (err) {
      if (term !== input.value.trim()) return;
      fill(results, emptyState('Search failed', err.message, h('button.btn', { type: 'button', onclick: () => void run() }, 'Try again')));
      toast(err.message, 'error');
      return;
    }
    if (term !== input.value.trim()) return;
    const parts = [];
    if (data.movies.length) parts.push(gridSection('Movies', data.movies.map((item) => movieCard(item))));
    if (data.series.length) parts.push(gridSection('Shows', data.series.map((series) => seriesCard(series))));
    if (data.episodes.length) parts.push(gridSection('Episodes', data.episodes.map((e) => frameCard(e, { play: false })), true));
    const total = data.movies.length + data.series.length + data.episodes.length;
    fill(results, ...(parts.length ? parts : [emptyState(
      `Nothing matches “${term}”`,
      'Check the spelling, or try part of the title.',
      h('button.btn', {
        type: 'button',
        onclick() {
          input.value = '';
          input.dispatchEvent(new Event('input'));
          input.focus();
        },
      }, 'Clear search'),
    )]));
    announce(total ? `${total} result${total === 1 ? '' : 's'}` : 'No results');
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 200);
  });
  const el = h('div',
    heading, tabs,
    h('label.search-field', icon('search'), input),
    results,
  );
  // Wait for the first results, so returning here with Back can restore the scroll position.
  if (q) await run();
  else fill(results, hint());
  return { el, cleanup: () => clearTimeout(timer) };
}

boot();
