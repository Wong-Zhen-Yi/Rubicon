import { ApiError, announce, api, emptyState, fill, forgetListings, clock, episodeCode, h, icon, languageName, libraryIcon, prefs, resolutionLabel, runtime, bytes, store, toast } from './lib.js';
import { createColumnToggle, makeCollapsibleColumn } from './columns.js';
import { hiddenNote, hideButton, setLibraryHidden } from './hide.js';
import { canGoBack, go, refreshLibraries, registerNavigation, state } from './nav.js';
import { art, frameCard, gridSection, movieCard, seriesCard, shelf, spotlight, watchHref } from './cards.js';
import { applyChange, keepFocus, liveCard, onStateChange, redrawCards, watchLive } from './live.js';
import { homeShortcutHelp, loadPairingQr, openPairDialog } from './pair.js';
import { playerView } from './player.js';
import { editLibrary, settingsView } from './settings.js';
import { storageBrowser } from './storage.js';

import { activityView, applyAppearance } from './preferences.js';
import { libraryTools, saveButton, savedTitles } from './browse.js';
import { photoCard, photoGridView, photosLibraryView } from './photos.js';
import { closePhotoViewer, showPhoto } from './photo-viewer.js';
import { modelCard, modelGridView, modelsLibraryView } from './models.js';
import { closeModelViewer, showModel } from './model-viewer.js';
import { lockButton, lockedNote, lockedStatusChip, lockNow, lockRemindersEnabled, lockState, onLockChange, onLockStatus, openUnlock, refreshLock } from './lock.js';
import { studio3dView } from './studio-3d.js';
import { photoStudioView } from './studio-photo.js';
import { videoStudioView } from './studio-video.js';
import { obsStudioView } from './studio-obs.js';

export { canGoBack, emptyState, frameCard, go, movieCard, refreshLibraries, seriesCard, state };

applyAppearance();
const app = document.getElementById('app');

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
  [/^\/studio\/3d$/, studio3dView],
  [/^\/studio\/photo$/, photoStudioView],
  [/^\/studio\/video$/, videoStudioView],
  [/^\/studio\/obs$/, obsStudioView],
  [/^\/search$/, searchView],
  [/^\/settings(?:\/(\w+))?$/, async (ctx) => {
    await librariesReady.catch(() => {});
    return settingsView(ctx);
  }],
];

let cleanup = null;
/** The page in `.main` hears about watch-state changes here (see live.js). */
let onWatch = null;
let renderSeq = 0;
let activePlayer = null;
let miniPlayerSeq = 0;
let shellRight = null;
let railToggle = null;
const compactNavigation = matchMedia(document.querySelector('link[href="/mobile.css"]').media);
compactNavigation.addEventListener('change', () => {
  renderRail();
  syncShellLayout(currentRoute().path);
});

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
  renderShellRight();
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
  redrawPage();
});

onLockStatus(() => {
  renderRail();
  renderShellRight();
});

/** Draw the same page again, with what's now shown. */
function redrawPage() {
  contentKey = null;
  return render();
}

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
const MAX_SCROLL_ENTRIES = 100;
const scrollByIdx = new Map();
let ignoreScrollSave = false;

function rememberScroll(idx, y) {
  if (idx < 0) return;
  scrollByIdx.delete(idx);
  scrollByIdx.set(idx, y);
  if (scrollByIdx.size > MAX_SCROLL_ENTRIES) {
    scrollByIdx.delete(scrollByIdx.keys().next().value);
  }
}

function routeKey(path, query) {
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Navigate to an app path. `replace` swaps the current history entry instead of adding one. */
function navigate(path, { replace = false } = {}) {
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
function hasBackHistory() {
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
  rememberScroll(entryIdx, y);
  if (flush) updateEntry({ scrollY: y });
}

function restoreScroll(y) {
  ignoreScrollSave = true;
  window.scrollTo(0, y);
  rememberScroll(entryIdx, y);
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
  syncShellLayout(path);
  markRail(path);
  renderShellRight(path);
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
  const show = async (el, reach) => {
    const initial = firstRender;
    firstRender = false;
    await (initial ? (fn) => fn() : swapView)(async () => {
      fill(main, el);
      reach?.(restoreY); // A list built as it is scrolled: far enough to go back to where it was.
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
    if (out?.el) await show(out.el, out.reach);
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
  forgetListings();
  state.me = null;
  showPairScreen('This device isn’t paired any more. Pair it again to keep watching.');
});

// ---------- Shell ----------
const studios = [
  ['3d', 'cube', '3D Studio'],
  ['photo', 'edit', 'Photo Studio'],
  ['video', 'scissors', 'Video Studio'],
  ['obs', 'broadcast', 'Broadcast Studio'],
];

const isStudioRoute = (path) => path.startsWith('/studio/');
const isWorkspaceRoute = (path) => isStudioRoute(path) || path === '/settings' || path.startsWith('/settings/');

function shellLeftKey(path) {
  return isWorkspaceRoute(path) ? 'col.shell.leftWorkspace' : 'col.shell.left';
}

function isShellLeftCollapsed(path = currentRoute().path) {
  if (compactNavigation.matches) return false;
  return Boolean(store.get(shellLeftKey(path), isWorkspaceRoute(path)));
}

function setShellLeftCollapsed(collapsed, path = currentRoute().path) {
  store.set(shellLeftKey(path), Boolean(collapsed));
  syncShellLayout(path);
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
}

function syncShellLayout(path = currentRoute().path) {
  const shell = document.querySelector('.shell');
  const rail = document.querySelector('.rail');
  if (!shell || !rail) return;
  const studio = isStudioRoute(path);
  const leftCollapsed = isShellLeftCollapsed(path);
  shell.classList.toggle('is-studio-route', studio);
  const search = rail.querySelector('a[data-path="/search"]');
  const hint = search?.querySelector('kbd');
  if (hint) {
    hint.hidden = isWorkspaceRoute(path);
    if (hint.hidden) search.removeAttribute('aria-keyshortcuts');
    else search.setAttribute('aria-keyshortcuts', 'Control+k Meta+k');
  }
  shell.classList.toggle('left-collapsed', leftCollapsed);
  rail.classList.toggle('is-collapsed', leftCollapsed);
  rail.dataset.collapsed = leftCollapsed ? 'true' : 'false';
  railToggle?.sync(leftCollapsed);
  if (shellRight) {
    shellRight.el.hidden = studio;
    shell.classList.toggle('right-collapsed', !studio && shellRight.isCollapsed());
  }
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    const { path, query } = currentRoute();
    if (e.defaultPrevented || !document.querySelector('.shell') || isWorkspaceRoute(path) || compactNavigation.matches
      || document.querySelector('dialog[open], .photo-viewer, .model-viewer, .player:not(.mini)')) return;
    e.preventDefault();
    const input = document.querySelector('.main .search-field input');
    if (path === '/search' && query.get('mode') !== 'files' && input) {
      input.focus();
      input.select();
    } else go('/search');
    return;
  }
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (e.key !== '[' && e.key !== ']') return;
  if (document.querySelector('dialog[open], .photo-viewer, .model-viewer, .player:not(.mini)')) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  const side = e.key === '[' ? 'left' : 'right';
  const studioToggle = document.querySelector(`.main .u-cols > .u-col-${side} > .u-col-head > .col-toggle`);
  if (studioToggle) {
    e.preventDefault();
    studioToggle.click();
    return;
  }
  if (side === 'left') {
    e.preventDefault();
    setShellLeftCollapsed(!isShellLeftCollapsed());
  } else if (shellRight && !shellRight.el.hidden) {
    e.preventDefault();
    shellRight.toggle();
  }
});

function ensureShell() {
  if (document.querySelector('.shell')) return;
  shellRight = makeCollapsibleColumn({
    side: 'right',
    title: 'Overview',
    iconName: 'panelRight',
    storageKey: 'col.shell.right',
    defaultCollapsed: true,
    className: 'shell-right',
    ariaLabel: 'Overview',
    onChange: (collapsed) => {
      document.querySelector('.shell')?.classList.toggle('right-collapsed', collapsed && !(shellRight?.el.hidden));
    },
  });
  fill(app,
    h('a.skip-link', { href: '#main', onclick: (e) => { e.preventDefault(); routeFocus(document.querySelector('.main')); } }, 'Skip to content'),
    h('div.loadbar', { 'aria-hidden': 'true' }),
    h('div.shell',
      h('nav.rail', { 'aria-label': 'Main' }),
      h('main.main', { id: 'main' }),
      shellRight.el,
    ),
    h('div.player-host'),
  );
  renderRail();
  syncShellLayout(currentRoute().path);
  renderShellRight(currentRoute().path);
}

function routeLabel(path) {
  if (path === '/') return 'Home';
  if (path === '/search') return 'Search';
  if (path === '/watchlist') return 'Watchlist';
  if (path === '/activity') return 'Activity';
  if (path.startsWith('/settings')) return 'Settings';
  if (path.startsWith('/library/')) {
    const id = Number(path.split('/')[2]);
    return state.libraries.find((l) => l.id === id)?.name || 'Library';
  }
  if (path.startsWith('/series/')) return 'Series';
  if (path.startsWith('/item/')) return 'Title';
  if (path.startsWith('/album/') || path.startsWith('/photos/')) return 'Photos';
  if (path.startsWith('/models/')) return '3D Models';
  return 'Rubicon';
}

function renderShellRight(path = currentRoute().path) {
  if (!shellRight || shellRight.el.hidden) return;
  const visibleLibs = state.libraries.filter((l) => !l.hidden);
  const currentTheme = store.get('theme', 'Dark');
  const openLocks = lockState.unlocked.length;
  const hiddenLocks = lockState.lockedCount || 0;
  const showLockCard = openLocks > 0 || (hiddenLocks > 0 && lockRemindersEnabled());
  fill(shellRight.body,
    h('section.sr-card',
      h('div.sr-head', h('span.sr-label', 'Workspace'), h('span.sr-pill', routeLabel(path))),
      h('button.btn.small', {
        type: 'button',
        onclick: () => {
          setShellLeftCollapsed(true, path);
          shellRight.setCollapsed(true);
          railToggle.el.focus();
        },
      }, icon('expand'), 'Focus mode'),
    ),
    showLockCard
      ? h('section.sr-card',
          h('div.sr-head',
            h('span.sr-label', 'Locked folders'),
            h('span.sr-pill' + (openLocks ? '.live' : ''), openLocks ? `${openLocks} open` : `${hiddenLocks} locked`),
          ),
          h('div.sr-lock-actions',
            openLocks
              ? h('button.btn.small', { type: 'button', onclick: () => lockNow() }, icon('lock'), 'Lock now')
              : h('button.btn.small', { type: 'button', onclick: () => openUnlock() }, icon('unlock'), 'Unlock'),
            h('a.btn.small.ghost', { href: '#/settings/locks' }, 'Manage'),
          ),
        )
      : null,
    h('section.sr-card',
      h('div.sr-head', h('span.sr-label', 'Studios')),
      h('div.sr-studio-grid',
        studios.map(([id, glyph, label]) =>
          h('a.sr-studio-btn', { href: '#/studio/' + id }, icon(glyph), h('span', label.replace(' Studio', ''))),
        ),
      ),
    ),

    visibleLibs.length
      ? h('section.sr-card',
          h('div.sr-head',
            h('span.sr-label', 'Libraries'),
            h('span.muted.small', String(visibleLibs.length)),
          ),
          h('div.sr-lib-list',
            visibleLibs.map((l) =>
              h('a.sr-lib-row', { href: `#/library/${l.id}` },
                icon(libraryIcon(l.type)),
                h('span.sr-lib-name', l.name),
                h('span.sr-lib-count', String(l.count)),
              ),
            ),
          ),
        )
      : null,

    h('section.sr-card',
      h('div.sr-head', h('span.sr-label', 'Theme')),
      h('div.sr-theme-pills',
        ...['Dark', 'OLED black', 'Light'].map((t) =>
          h('button.st3-pill' + (currentTheme === t ? '.active' : ''), {
            type: 'button', 'aria-pressed': String(currentTheme === t),
            onclick: () => {
              store.set('theme', t);
              applyAppearance();
              keepFocus(shellRight.body, () => renderShellRight(path));
            },
          }, t === 'OLED black' ? 'OLED' : t),
        ),
      ),
    ),
    h('section.sr-card',
      h('div.sr-head', h('span.sr-label', 'Keyboard shortcuts')),
      h('div.sr-head', 'Toggle navigation', h('kbd', 'Alt + [')),
      h('div.sr-head', 'Toggle overview', h('kbd', 'Alt + ]')),
    ),
  );
}

async function reloadLibraries(opts) {
  state.libraries = await api('/api/libraries', opts);
  renderRail();
  renderShellRight();
}

registerNavigation({ go: navigate, canGoBack: hasBackHistory, redraw: redrawPage, refreshLibraries: reloadLibraries });

function railLink(attrs, glyph, label, ...extra) {
  return h('a', { title: label, ...attrs }, icon(glyph), h('span.rail-label', label), ...extra);
}

function addLibrary() {
  editLibrary(null, () => {
    if (currentRoute().path === '/settings/libraries') redrawPage();
    else go('/settings/libraries');
  });
}

function renderRail() {
  const rail = document.querySelector('.rail');
  if (!rail) return;
  const search = railLink({ href: '#/search', 'data-path': '/search' }, 'search', 'Search');
  const primary = [railLink({ href: '#/', 'data-path': '/' }, 'home', 'Home'), search];
  const libraries = state.libraries.filter((l) => !l.hidden).map((l) => h('div.rail-library',
    railLink({ href: `#/library/${l.id}`, 'data-path': `/library/${l.id}` }, libraryIcon(l.type), l.name, h('span.count', String(l.count))),
    h('button.rail-hide', { type: 'button', title: 'Hide on every device', 'aria-label': `Hide ${l.name}`, onclick: () => setLibraryHidden(l, true) }, icon('eyeOff')),
  ));
  const studioLinks = studios.map(([id, glyph, label]) =>
    railLink({ href: '#/studio/' + id, 'data-path': '/studio/' + id }, glyph, label));
  const activity = railLink({ href: '#/activity', 'data-path': '/activity' }, 'activity', 'Activity');
  const saved = railLink({ href: '#/watchlist', 'data-path': '/watchlist' }, 'list', 'Watchlist');
  const settings = railLink({ href: '#/settings', 'data-path': '/settings' }, 'gear', 'Settings');
  // Locked folders are hidden until their PIN is entered on this device; while any is open, this locks them again.
  const unlocked = lockState.unlocked.length > 0;
  const lockedCount = lockState.lockedCount || 0;
  const hasLockedIndicator = !unlocked && lockedCount > 0 && lockRemindersEnabled();
  const lockTitle = unlocked
    ? `Lock now (${lockState.unlocked.length} unlocked on this device)`
    : hasLockedIndicator
      ? `Unlock (${lockedCount} locked folder${lockedCount === 1 ? '' : 's'} hidden)`
      : 'Unlock';
  const lockEntry = railLink({
    href: '#',
    title: lockTitle,
    'data-lock': unlocked ? 'open' : 'closed',
    'data-has-locked': hasLockedIndicator ? 'true' : undefined,
    'data-locked-count': lockedCount ? String(lockedCount) : undefined,
    onclick: (e) => { e.preventDefault(); if (unlocked) lockNow(); else openUnlock(); },
  }, unlocked ? 'lock' : 'unlock', unlocked ? 'Lock now' : 'Unlock');
  // Only the computer running the server can let new devices in.
  const pair = state.me?.local
    ? railLink({ href: '#', onclick: (e) => { e.preventDefault(); openPairDialog(); } }, 'qr', 'Pair a device')
    : null;

  if (compactNavigation.matches) {
    railToggle = null;
    fill(rail, primary,
      railDisclosure('Libraries', 'folder', [...libraries,
        railLink({ href: '#/settings/libraries' }, 'gear', state.me?.canManage ? 'Manage libraries' : 'See libraries')]),
      saved,
      railDisclosure('More', 'grid', [activity, settings, pair, lockEntry, h('div.menu-label', 'Studios'), ...studioLinks]),
    );
  } else {
    railToggle = createColumnToggle({
      side: 'left',
      label: 'navigation sidebar',
      collapsed: isShellLeftCollapsed(),
      onToggle: () => setShellLeftCollapsed(!isShellLeftCollapsed()),
    });
    search.append(h('kbd', { 'aria-hidden': 'true' }, /Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'));

    fill(rail,
      h('div.rail-head',
        h('a.brand', { href: '#/', title: 'Rubicon' }, h('img', { src: '/icon.svg', alt: '' }), h('span.brand-name', 'Rubicon')),
        railToggle.el,
      ),
      primary, saved, activity,
      (libraries.length || state.me?.canManage) ? h('div.rail-group', 'Libraries',
        libraries.length && state.me?.canManage ? h('button.col-toggle', {
          type: 'button', title: 'Add library', 'aria-label': 'Add library', onclick: addLibrary,
        }, icon('plus')) : null) : null,
      libraries.length ? libraries : state.me?.canManage ? h('button.rail-add', {
        type: 'button', title: 'Add library', onclick: addLibrary,
      }, icon('plus'), h('span.rail-label', 'Add library')) : null,
      h('div.rail-group', 'Studios'),
      studioLinks,
      h('div.spacer'), lockEntry, pair, settings,
    );
  }
  markRail(currentRoute().path);
  syncShellLayout(currentRoute().path);
}

function railDisclosure(label, glyph, links) {
  const trigger = h('summary', icon(glyph), label);
  const panel = h('div.rail-menu', {
    onclick(e) {
      if (!e.target.closest('a') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      closeDisclosure(disclosure);
    },
  }, h('div.sheet-head', h('strong', label),
    h('button.icon-btn', { type: 'button', 'aria-label': 'Close ' + label, onclick: () => closeDisclosure(disclosure) }, icon('close'))),
    links);
  const disclosure = h('details', {
    name: 'navigation', onkeydown: dismissDisclosureOnEscape,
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
  shellRight = null;
  railToggle = null;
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
    h('button.btn.primary.large', { type: 'button', onclick: () => start(me) }, 'Open library', icon('right')),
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

/** The answer to a /api/home request that boot() sent early. Set only while start() draws the first page. */
let earlyHome = null;

async function start(me, home = null) {
  // A server that hasn't restarted after an update doesn't say who may manage it.
  state.me = { ...me, canManage: me.canManage ?? me.local };
  fill(app);
  live.start();
  // Load the library list and the first page at the same time rather than one after the other.
  librariesReady = refreshLibraries();
  refreshLock().then(renderRail, () => {});
  earlyHome = home;
  render(); // Home takes `earlyHome` before this returns; any other page leaves it unused.
  earlyHome = null;
  await librariesReady;
}

async function boot() {
  const { path } = currentRoute();
  const pairing = pairingCodeIn(path);
  if (pairing) return redeemPairing(pairing);
  const savedSplash = store.get('splash', null);
  const shouldSplash = savedSplash !== null
    ? Boolean(savedSplash)
    : !(touchDevice.matches && store.get('mobileSplashSeen', false));
  // Ask for Home together with /api/me. Any failure gives null, and Home then asks again as usual. This doesn't use
  // api(), which would tell a browser that was never paired that it isn't paired any more.
  const home = path === '/' && !shouldSplash
    ? fetch('/api/home', { headers: { 'X-Requested-With': 'rubicon' } }).then((res) => (res.ok ? res.json() : null)).catch(() => null)
    : null;
  try {
    const me = await api('/api/me').catch((err) => {
      if (err.status === 401) return null;
      throw err;
    });
    if (!me) return showPairScreen();
    if (shouldSplash) return showSplash(me);
    await start(me, home);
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
  const enter = h('button.btn.primary.large', { type: 'button', onclick: () => start(me) }, 'Open library', icon('right'));
  const pair = me.local
    ? h('div.splash-pair', { hidden: true },
      h('div.qr-frame'),
      h('p.muted.small', 'Scan to pair a device. This code keeps working until you replace it.'),
    )
    : null;
  fill(app,
    h('div.auth.splash',
      h('div.splash-card',
        h('h1', h('img', { src: '/icon.svg', alt: '', width: 72, height: 72 }), 'Rubicon'),
        h('p.splash-caption', 'Your personal media library'),
        enter,
        pair,
      ),
    ),
  );
  if (touchDevice.matches) store.set('mobileSplashSeen', true);
  enter.focus();
  // Skip the pair POST when /api/me already knows no QR address exists (loopback-only host).
  if (pair && me.canPair) {
    const qr = pair.querySelector('.qr-frame');
    const paired = (device) => fill(pair.querySelector('p'), `Paired ${device}. Scan to pair another device.`);
    loadPairingQr(qr, paired).then((ok) => {
      if (ok && app.contains(pair)) pair.hidden = false;
    });
  }
}

const touchDevice = matchMedia('(hover: none) and (pointer: coarse)');
const LIBRARY_ARTWORK_CONCURRENCY = 2;

/** Stands for the photo viewer in the route table; render() opens the viewer over the page instead. */
function photoView() {}
/** Stands for the 3D model viewer, which render() opens over the page in the same way. */
function modelView() {}

// ---------- Home ----------
async function watchlistView() {
  let titles = await savedTitles();
  const count = h('div.sub');
  const results = h('div');
  const filter = h('input', { type: 'search', placeholder: 'Filter saved titles', 'aria-label': 'Filter saved titles' });
  const kind = h('select', { 'aria-label': 'Watchlist type' },
    h('option', { value: 'all' }, 'All titles'), h('option', { value: 'movies' }, 'Movies'), h('option', { value: 'shows' }, 'Shows'));
  const tools = h('div.toolbar', h('label.search-field.compact', icon('search'), filter), kind);
  const el = h('div.watchlist', h('div.page-head', h('div', h('h1', 'Watchlist'), count), tools), results);
  const draw = () => {
    const term = filter.value.trim().toLowerCase();
    const shown = titles.filter(x => (kind.value === 'all' || (kind.value === 'movies') === Boolean(x.kind))
      && x.title.toLowerCase().includes(term));
    tools.hidden = !titles.length;
    count.textContent = (shown.length === titles.length ? '' : shown.length + ' of ') +
      titles.length + (titles.length === 1 ? ' title' : ' titles') + ' saved on this device';
    if (!titles.length) {
      fill(results, emptyState('Save something for later', 'Open the ••• menu on a title to add it to this device’s watchlist.',
        h('a.btn.primary', { href: '#/' }, 'Browse Home')));
    } else if (!shown.length) {
      fill(results, emptyState('No matching titles', 'Try another title or type.', h('button.btn', {
        type: 'button', onclick() { filter.value = ''; kind.value = 'all'; draw(); filter.focus(); },
      }, 'Clear filters')));
    } else {
      fill(results, h('div.grid', shown.map(x => x.kind ? movieCard(x) : seriesCard(x))));
    }
  };
  filter.addEventListener('input', draw);
  kind.addEventListener('change', draw);
  draw();
  const refresh = async (opts) => {
    try {
      titles = await savedTitles(opts);
      if (el.isConnected) draw();
    } catch (error) { toast(error.message); }
  };
  const changes = onStateChange(titles.filter(x => x.kind), () => refresh({ background: true }));
  const onSaved = () => refresh();
  window.addEventListener('watchlistchange', onSaved);
  return { el, onWatch: changes.handle, cleanup() {
    changes.cancel();
    window.removeEventListener('watchlistchange', onSaved);
  } };
}

async function homeView() {
  const el = h('div.home');
  const data = await earlyHome ?? await api('/api/home');
  // Another device may have hidden or shown a library since the side bar was drawn: make it match these shelves.
  const listed = librariesReady.then(() => {
    const ids = (list) => list.map((l) => l.id).sort().join();
    if (ids(data.recent.map((r) => r.library)) !== ids(state.libraries.filter((l) => !l.hidden))) return refreshLibraries();
  }).catch(() => {});
  // An empty Home says whether libraries are hidden, which only the library list knows.
  if (!data.recent.length) await listed;
  let cleanups = drawHome(el, data);
  const changes = onStateChange(data.continueWatching, async () => {
    const fresh = await api('/api/home', { background: true }).catch(() => null);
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

function featuredTitles(choices, cleanups) {
  let index = 0;
  const stage = h('div.featured-stage', spotlight(choices[0], 'Featured'));
  if (choices.length === 1) return stage;

  const counter = h('span', '1 / ' + choices.length);
  const change = (step) => {
    index = (index + step + choices.length) % choices.length;
    const hero = spotlight(choices[index], 'Featured');
    stage.firstElementChild.replaceWith(hero);
    counter.textContent = (index + 1) + ' / ' + choices.length;
    if (stage.matches(':focus-within')) announce(hero.querySelector('h2').textContent);
  };
  const controls = h('div.featured-controls',
    counter,
    h('button.icon-btn', { type: 'button', 'aria-label': 'Previous featured title', onclick: () => change(-1) }, icon('left')),
    h('button.icon-btn', { type: 'button', 'aria-label': 'Next featured title', onclick: () => change(1) }, icon('right')),
  );
  if (!reducedMotion.matches && !store.get('reduceMotion', false)) {
    let paused = false;
    const pause = h('button.icon-btn', { type: 'button', onclick() {
      paused = !paused;
      sync();
    } });
    function sync() {
      pause.title = paused ? 'Resume rotation' : 'Pause rotation';
      pause.setAttribute('aria-label', pause.title);
      fill(pause, icon(paused ? 'play' : 'pause'));
    }
    sync();
    controls.append(pause);
    const timer = setInterval(() => {
      if (paused || document.hidden || document.documentElement.classList.contains('pairing-open')
        || stage.matches(':focus-within, :hover') || !stage.isConnected) return;
      change(1);
    }, 12000);
    cleanups.push(() => clearInterval(timer));
  }
  // Leave vertical page scrolling and pinch zoom to the browser.
  let touch;
  stage.addEventListener('touchstart', (event) => {
    touch = event.touches.length === 1 && !event.target.closest('a,button') ? event.touches[0] : null;
  }, { passive: true });
  stage.addEventListener('touchend', (event) => {
    if (!touch) return;
    const dx = event.changedTouches[0].clientX - touch.clientX;
    const dy = event.changedTouches[0].clientY - touch.clientY;
    touch = null;
    if (Math.abs(dx) > Math.max(50, 2 * Math.abs(dy))) change(dx < 0 ? 1 : -1);
  }, { passive: true });
  stage.append(controls);
  return stage;
}

/** Fills `el` with the Home page. Returns what to call before it is removed or drawn again. */
function drawHome(el, data) {
  const cleanups = [];

  const choices = data.recent.flatMap(r => r.items || r.series || []);
  const tools = h('div.home-tools',
    lockedStatusChip(),
    choices.length ? h('button.btn', { type: 'button', onclick: async () => {
      try {
        const pick = await api('/api/surprise');
        if (pick && el.isConnected) location.hash = watchHref(pick);
      } catch (error) { toast(error.message); }
    } }, icon('shuffle'), 'Surprise me') : null,
    h('a.btn.manage-libraries', { href: '#/settings/libraries' }, icon('folder'), state.me?.canManage ? 'Manage libraries' : 'Libraries'),
  );
  el.append(h('header.home-head',
    h('h1', 'Home'),
    h('div.phone-brand', { 'aria-hidden': 'true' }, h('img', { src: '/icon.svg', alt: '', width: 28, height: 28 }), 'Rubicon'),
    tools));

  // `recent` has an entry for every library, so this doesn't need to wait for the library list.
  if (!data.recent.length && state.libraries.some((l) => l.hidden)) {
    el.append(
      lockedNote({ context: 'library' }),
      emptyState('Every library is hidden', 'Your files haven’t moved. Choose what to show in Settings.', h('a.btn.primary', { href: '#/settings/libraries' }, icon('eye'), 'Choose libraries')),
    );
    return cleanups;
  }
  if (!data.recent.length && !state.me?.canManage) {
    el.append(lockedNote({ context: 'library' }), emptyState('Nothing to watch yet', 'Libraries are added on the computer running Rubicon.'));
    return cleanups;
  }
  if (!data.recent.length) {
    el.append(
      lockedNote({ context: 'library' }),
      h('section.welcome',
        h('div.eyebrow', 'Get started'),
        h('h2', 'Add your first library'),
        h('p', 'Choose a folder of movies, TV shows, photos or 3D models to browse here.'),
        h('button.btn.primary.large', { type: 'button', onclick: addLibrary }, icon('plus'), 'Add a library'),
      ),
      h('section.studio-launcher', h('h2', 'Studios'),
        h('div.studio-links', studios.map(([id, glyph, label]) =>
          h('a.studio-link', { href: '#/studio/' + id, 'data-studio': id },
            icon(glyph), h('span', label), icon('right'))))),
    );
    return cleanups;
  }

  const featured = data.continueWatching[0] ? [data.continueWatching[0], 'Continue watching'] : data.nextUp[0] ? [data.nextUp[0], 'Next up'] : null;
  if (featured) el.append(spotlight(...featured));
  else if (choices.length) el.append(featuredTitles(choices, cleanups));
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
      rememberScroll(entryIdx, 0);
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

  const sortToggle = h('button.btn.phone-sort', {
    type: 'button', 'aria-expanded': 'false', 'aria-label': 'Sorting and library options',
    onclick() {
      sortToggle.setAttribute('aria-expanded', String(sortToggle.getAttribute('aria-expanded') !== 'true'));
    },
  }, icon('sort'), 'Sort');
  const el = h('div.video-library',
    hiddenNote(lib),
    lockedNote({ context: 'library' }),
    h('div.page-head',
      h('div', h('h1', lib.name), count),
      h('div.toolbar',
        h('label.search-field.compact', icon('search'), filter), sortToggle, sortBy, order, reshuffle, hideButton(lib),
      ),
    ),
    entries.length
      ? [facets.tools, h('div.library-results', h('div.library-content', grid, more, noMatches), facets.index)]
      : emptyState('This library is empty', lib.lastScanAt ? 'No videos were found in its folders.' : 'The first scan has not finished yet.', h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')),
  );
  // Shows count their episodes, which only the server knows.
  const changes = onStateChange([], async () => {
    const fresh = await api(`/api/libraries/${lib.id}`, { background: true }).catch(() => null);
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
  const upscale = askUpscale();
  const [data] = await Promise.all([
    api(`/api/series/${params[0]}`),
    librariesReady.catch(() => {}),
  ]);
  const s = data.series;
  const seasons = [...new Set(data.episodes.map((e) => e.season))];
  let current = query.has('season') ? Number(query.get('season')) : (data.nextUp?.season ?? seasons[0]);
  if (!seasons.includes(current)) current = seasons[0];

  const list = h('div.episodes');
  const progress = h('span.sub', { role: 'status' });
  const unwatched = h('input', { type: 'checkbox', onchange: () => drawSeason() });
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
            tabs.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
            updateEntry({}, `#/series/${s.id}?season=${encodeURIComponent(n)}`);
            announce(seasonName(n));
          },
        }, seasonName(n)),
      ),
    );
    const season = data.episodes.filter(e => e.season === current);
    const remaining = season.filter(e => !e.watched);
    progress.textContent = `${season.length - remaining.length} of ${season.length} watched`;
    const shown = unwatched.checked ? remaining : season;
    fill(list, ...shown.map(e => episodeRow(e, () => refresh())));
    if (!shown.length) list.append(emptyState('Season complete', 'Turn off “Unwatched only” to see every episode.'));
  };
  const refresh = async (opts) => {
    const fresh = await api(`/api/series/${s.id}`, opts);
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
      state.me?.canManage && n ? upscaleToggle(upscale, n.width, n.height) : null,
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

  const el = h('div.title-view',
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
            h('span', `${data.episodes.length} episode${data.episodes.length === 1 ? '' : 's'}`),
          ),
          actions,
        ),
      ),
    ),
    h('div.episode-head', h('h2', 'Episodes'), progress, h('label.check', unwatched, 'Unwatched only')),
    seasons.length > 1 ? tabs : null,
    list,
  );
  const changes = onStateChange(data.episodes, () => el.isConnected && refresh({ background: true }).catch(() => {}));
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

function canUpscaleVideo(upscale, width, height) {
  if (!upscale?.available || !height) return false;
  const boxH = upscale.target || 1080;
  const boxW = Math.round((boxH * 16) / 9);
  if (width) return width < boxW && height < boxH;
  return height < boxH;
}

let upscaleAsk = null;
/**
 * Asks whether the server can upscale: `status` is its answer, null when that failed, or undefined until `ready`. The
 * first answer after the server starts takes seconds, because it tries the graphics card, so title pages don't wait for
 * it. Pages opened meanwhile share one request: a browser allows only six at a time.
 */
function askUpscale() {
  if (upscaleAsk) return upscaleAsk;
  const ask = { status: undefined };
  ask.ready = api('/api/upscale').catch(() => null).then((status) => {
    ask.status = status;
    if (status) store.set('upscaleSeen', { available: status.available, target: status.target });
    upscaleAsk = null;
  });
  upscaleAsk = ask;
  return ask;
}

/**
 * The upscaling switch for a video of this size. Until the answer of `askUpscale` is here it can't be seen or used,
 * but it takes up its space if the last answer says it will be needed, so the buttons after it don't move.
 */
function upscaleToggle(upscale, width, height) {
  const waiting = upscale.status === undefined;
  const text = h('span');
  const input = h('input', {
    type: 'checkbox',
    async onchange() {
      const next = input.checked;
      input.disabled = true;
      try {
        await api('/api/settings', { method: 'PUT', body: { upscale: next } });
        upscale.status.enabled = next;
      } catch (err) {
        input.checked = !next;
        toast(err.message, 'error');
      } finally {
        input.disabled = false;
      }
    },
  });
  const label = h('label.check', input, text);
  const draw = (status) => {
    const boxH = status?.target || 1080;
    text.textContent = `Upscale to ${boxH === 2160 ? '4K' : `${boxH}p`}`;
    input.checked = Boolean(status?.enabled);
    label.hidden = !canUpscaleVideo(status, width, height);
  };
  draw(waiting ? store.get('upscaleSeen', { available: true }) : upscale.status);
  if (waiting) {
    label.style.visibility = 'hidden';
    upscale.ready.then(() => {
      // Without the switch its space stays empty: closing it would move the buttons.
      if (!canUpscaleVideo(upscale.status, width, height)) return;
      draw(upscale.status);
      label.style.visibility = '';
    });
  }
  return label;
}

// ---------- Item ----------
async function itemView({ params }) {
  const upscale = askUpscale();
  const [it] = await Promise.all([
    api(`/api/items/${params[0]}`),
    librariesReady.catch(() => {}),
  ]);
  const m = it.media;
  const isEp = it.kind === 'episode';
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
      state.me?.canManage && m.video?.width ? upscaleToggle(upscale, m.video.width, m.video.height) : null,
      state.me?.local ? h('a.btn', { href: `#/studio/video?itemId=${it.id}` }, icon('scissors'), 'Edit video') : null,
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
  const el = h('div.title-view',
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
  // Looking through the server's folders is part of managing it.
  const canBrowse = Boolean(state.me?.canManage);
  const files = canBrowse && query.get('mode') === 'files';
  const heading = h('div.page-head', h('h1', 'Search'));
  const tabs = !canBrowse ? null : h('nav.tabs', { 'aria-label': 'Search type' },
    h('a', { href: '#/search', 'aria-current': files ? undefined : 'page' }, icon('film'), 'Titles'),
    h('a', { href: '#/search?mode=files', 'aria-current': files ? 'page' : undefined }, icon('folder'), 'Files & folders'),
  );
  if (files) {
    await librariesReady.catch(() => {});
    const browser = storageBrowser({ libraries: state.libraries });
    return { el: h('div.search-page.storage-page', heading, tabs, lockedNote({ context: 'files' }), browser.el), cleanup: browser.cleanup };
  }
  const q = query.get('q') ?? '';
  // Autofocus opens the keyboard on phones and covers the first results; let the viewer tap when ready.
  const input = h('input', {
    type: 'search', value: q, placeholder: 'Movies, shows or episodes', 'aria-label': 'Search',
    autofocus: touchDevice.matches ? undefined : true, enterKeyHint: 'search',
  });
  const results = h('div');
  const hint = () => h('div.search-hint',
    h('h2', 'Search across libraries'),
    h('p.muted', 'Enter part of a movie, show or episode title.'),
    h('a.btn', { href: '#/watchlist' }, icon('list'), 'View watchlist'));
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
    if (total) parts.unshift(h('p.muted', `${total} result${total === 1 ? '' : 's'}`));
    fill(results, ...(parts.length ? parts : [
      lockedNote({ context: 'search' }),
      emptyState(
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
      ),
    ]));
    announce(total ? `${total} result${total === 1 ? '' : 's'}` : 'No results');
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 200);
  });
  const el = h('div.search-page',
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
