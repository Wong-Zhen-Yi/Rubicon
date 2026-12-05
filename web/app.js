import { ApiError, announce, api, fill, clock, episodeCode, h, icon, languageName, resolutionLabel, runtime, bytes, store, toast } from './lib.js';
import { homeShortcutHelp, openPairDialog } from './pair.js';
import { activeMiniplayerId, closeMiniplayer, isMiniplayerActive, playerView } from './player.js';
import { settingsView } from './settings.js';

const app = document.getElementById('app');
export const state = { me: null, libraries: [] };

// ---------- Routing ----------
const routes = [
  [/^\/$/, homeView],
  [/^\/library\/(\d+)$/, libraryView],
  [/^\/series\/(\d+)$/, seriesView],
  [/^\/item\/(\d+)$/, itemView],
  [/^\/watch\/(\d+)$/, playerView],
  [/^\/search$/, searchView],
  [/^\/settings(?:\/(\w+))?$/, settingsView],
];

let mainCleanup = null;
let mainRouteKey = null;
let mainTitle = '';
let watchCleanup = null;
let watchRouteId = null;
let watchTitle = '';
let renderSeq = 0;
let guideCollapsed = store.get('guideCollapsed', false);
let mobileTileCols = store.get('mobileCols', 2) === 1 ? 1 : 2;
const compactNavigation = matchMedia('(max-width: 760px)');
compactNavigation.addEventListener('change', renderRail);

function applyTileLayout(rootEl = document) {
  for (const g of rootEl.querySelectorAll('.yt-grid')) {
    g.classList.toggle('single-col', mobileTileCols === 1);
  }
}

function tileDensityButton() {
  const btn = h('button.yt-density-btn', {
    type: 'button',
    title: mobileTileCols === 2 ? 'Switch to single-column cards' : 'Switch to 2-column tiles',
    'aria-label': mobileTileCols === 2 ? 'Switch to single-column cards' : 'Switch to 2-column tiles',
    onclick() {
      mobileTileCols = mobileTileCols === 2 ? 1 : 2;
      store.set('mobileCols', mobileTileCols);
      sync();
      applyTileLayout();
    },
  });
  const sync = () => {
    fill(btn, icon(mobileTileCols === 2 ? 'grid2' : 'list1'));
    const label = mobileTileCols === 2 ? 'Switch to single-column cards' : 'Switch to 2-column tiles';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', String(mobileTileCols === 2));
  };
  sync();
  return btn;
}

// YouTube desktop shortcut: press '/' outside inputs/player to focus search immediately.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
  if (document.querySelector('.watch-page')) return;
  if (topSearchInput && topSearchInput.offsetParent !== null) {
    e.preventDefault();
    topSearchInput.focus();
    topSearchInput.select();
  }
});

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
let entryIdx = -1;
let replacing = false;

/** Navigate to an app path. `replace` swaps the current history entry instead of adding one. */
export function go(path, { replace = false } = {}) {
  if (!replace) {
    clearTimeout(scrollTimer);
    saveScroll();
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
  } catch {}
}

function saveScroll() {
  if (document.querySelector('.shell.is-watch, .main > .skeleton')) return;
  updateEntry({ scrollY: Math.round(window.scrollY) });
}
let scrollTimer = 0;
window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  const hash = location.hash;
  scrollTimer = setTimeout(() => {
    if (location.hash === hash) saveScroll();
  }, 150);
}, { passive: true });
document.addEventListener('click', (e) => {
  for (const menu of document.querySelectorAll('.rail details[open], .ep-options[open], .card-menu[open]')) {
    if (!menu.contains(e.target)) menu.open = false;
  }
}, true);
document.addEventListener('click', (e) => {
  const link = e.target.closest?.('a[href^="#"]');
  if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  clearTimeout(scrollTimer);
  saveScroll();
}, true);

function currentRoute() {
  const raw = location.hash.slice(1) || '/';
  const [path, qs] = raw.split('?');
  return { path, query: new URLSearchParams(qs ?? '') };
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function swapView(update) {
  // Skip view transitions while a live miniplayer or PiP is active so the playing video never flickers.
  if (!document.startViewTransition || reducedMotion.matches || document.hidden || isMiniplayerActive()) {
    update();
    return Promise.resolve();
  }
  const t = document.startViewTransition(update);
  t.ready.catch(() => {});
  t.finished.catch(() => {}).finally(clearHeroMarks);
  return t.updateCallbackDone.catch(() => {});
}

function clearHeroMarks() {
  for (const el of document.querySelectorAll('.card .art[style*="view-transition-name"]')) el.style.viewTransitionName = '';
}

document.addEventListener('click', (e) => {
  const card = e.target.closest?.('a.card');
  if (!card || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  clearHeroMarks();
  if (!/^#\/(item|series)\//.test(card.getAttribute('href') ?? '') || document.querySelector('.title-layout > .art')) return;
  const artEl = card.querySelector('.art');
  if (artEl) artEl.style.viewTransitionName = 'hero-art';
});

let busyTimer = 0;
function setBusy(on) {
  clearTimeout(busyTimer);
  const bar = document.querySelector('.loadbar');
  const main = document.querySelector('.main');
  if (on) {
    main?.setAttribute('aria-busy', 'true');
    busyTimer = setTimeout(() => bar?.classList.add('on'), 150);
  } else {
    main?.removeAttribute('aria-busy');
    bar?.classList.remove('on');
  }
}

function routeFocus(main) {
  if (main.contains(document.activeElement) && document.activeElement !== main) return;
  const target = main.querySelector('[autofocus]') ?? main.querySelector('h1');
  if (!target) return;
  if (target.matches('h1')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

function closeWatchLayer() {
  closeMiniplayer();
  if (watchCleanup) {
    try { watchCleanup(); } catch {}
    watchCleanup = null;
  }
  watchRouteId = null;
  watchTitle = '';
  const layer = document.getElementById('watch-layer');
  if (layer) {
    layer.classList.remove('is-mini');
    layer.hidden = true;
    fill(layer);
  }
}

let firstRender = true;
async function render() {
  const seq = ++renderSeq;
  const { path, query } = currentRoute();
  const pairing = pairingCodeIn(path);
  if (pairing) {
    closeWatchLayer();
    return redeemPairing(pairing);
  }
  if (!state.me) return;
  const entry = history.state;
  if (Number.isInteger(entry?.idx)) entryIdx = entry.idx;
  else {
    entryIdx = replacing ? Math.max(0, entryIdx) : entryIdx + 1;
    updateEntry({ idx: entryIdx });
  }
  replacing = false;
  const restoreY = Number(entry?.scrollY) || 0;
  const hit = routes.map(([re, view]) => [path.match(re), view]).find(([m]) => m);
  ensureShell();
  const shell = document.querySelector('.shell');
  const main = document.querySelector('.main');
  const watchLayer = document.getElementById('watch-layer');
  const isWatch = /^\/watch\//.test(path);
  syncTopSearch(path, query);
  markRail(path);

  // ---- Watch route: render into persistent #watch-layer while keeping <main> intact (zero refresh on back/PiP) ----
  if (isWatch && hit) {
    const [m, view] = hit;
    const itemId = m[1];
    shell.classList.add('is-watch');

    // Re-expanding the currently minimized / PiP video: flip CSS in place with zero reload or DOM detach.
    if (watchRouteId === itemId && activeMiniplayerId() === itemId && watchLayer.firstElementChild) {
      const out = await view({ params: m.slice(1), query, main: watchLayer });
      watchCleanup = out?.cleanup ?? watchCleanup;
      watchLayer.hidden = false;
      watchLayer.classList.remove('is-mini');
      window.scrollTo(0, 0);
      if (watchTitle) document.title = `${watchTitle} – Rubicon`;
      return;
    }

    closeWatchLayer();
    watchLayer.hidden = false;
    watchLayer.classList.remove('is-mini');
    fill(watchLayer, skeleton());
    setBusy(true);
    try {
      const out = await view({ params: m.slice(1), query, main: watchLayer });
      if (seq !== renderSeq) {
        out?.cleanup?.();
        return;
      }
      watchRouteId = itemId;
      watchCleanup = out?.cleanup ?? null;
      watchTitle = out?.title ?? '';
      setBusy(false);
      if (out?.el) {
        fill(watchLayer, out.el);
        window.scrollTo(0, 0);
      }
      if (watchTitle) document.title = `${watchTitle} – Rubicon`;
    } catch (err) {
      if (seq !== renderSeq) return;
      setBusy(false);
      if (err instanceof ApiError && err.status === 401) return;
      fill(watchLayer, emptyState('Something went wrong', err.message, h('button.btn', { onclick: render }, 'Try again')));
    }
    return;
  }

  // ---- Browse route: unhide <main> and keep #watch-layer alive if minimized or in native PiP ----
  shell.classList.remove('is-watch');
  if (watchCleanup) {
    try { watchCleanup(); } catch {}
    if (isMiniplayerActive()) {
      watchLayer.hidden = false;
      watchLayer.classList.add('is-mini');
    } else {
      watchCleanup = null;
      watchRouteId = null;
      watchTitle = '';
      watchLayer.classList.remove('is-mini');
      watchLayer.hidden = true;
      fill(watchLayer);
    }
  } else if (!isMiniplayerActive()) {
    watchLayer.hidden = true;
  }

  const routeKey = `${path}?${query.toString()}`;
  // Returning to the exact browse page we came from (e.g. clicking PiP or Back): reveal it immediately with zero refresh.
  if (mainRouteKey === routeKey && main.hasChildNodes() && !main.querySelector('.skeleton')) {
    window.scrollTo(0, restoreY);
    if (mainTitle) document.title = `${mainTitle} – Rubicon`;
    return;
  }

  if (mainCleanup) {
    try { mainCleanup(); } catch {}
    mainCleanup = null;
  }
  if (!main.hasChildNodes()) fill(main, skeleton());
  const show = async (el) => {
    const initial = firstRender;
    firstRender = false;
    await (initial ? (fn) => fn() : swapView)(async () => {
      fill(main, el);
      window.scrollTo(0, restoreY);
      const hero = main.querySelector('.title-layout > .art img');
      if (hero && document.startViewTransition) {
        await Promise.race([hero.decode().catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
      }
    });
    if (!initial) routeFocus(main);
  };
  if (!hit) {
    mainRouteKey = null;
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
    mainCleanup = out?.cleanup ?? null;
    mainRouteKey = routeKey;
    setBusy(false);
    if (out?.el) await show(out.el);
    if (seq !== renderSeq) return;
    const heading = main.querySelector('h1');
    const title = out?.title ?? heading?.textContent;
    if (title) {
      mainTitle = title;
      document.title = `${title} – Rubicon`;
    }
  } catch (err) {
    if (seq !== renderSeq) return;
    setBusy(false);
    mainRouteKey = null;
    if (err instanceof ApiError && err.status === 401) return;
    await show(emptyState('Something went wrong', err.message, h('button.btn', { onclick: render }, 'Try again')));
  }
}

function skeleton() {
  const cards = Array.from({ length: 8 }, () =>
    h('div.yt-card',
      h('div.art.wide.skel'),
      h('div.yt-card-body',
        h('div.yt-avatar.skel'),
        h('div.yt-card-text', h('div.skel.skel-line'), h('div.skel.skel-line.short')),
      ),
    ),
  );
  return h('div.skeleton', h('p.visually-hidden', { role: 'status' }, 'Loading'), h('div.yt-grid', cards));
}

window.addEventListener('hashchange', render);
window.addEventListener('rubicon:signed-out', () => {
  closeMiniplayer();
  state.me = null;
  showPairScreen('This device isn’t paired any more. Pair it again to keep watching.');
});

// ---------- Shell (YouTube Topbar + Collapsible Guide / Mobile Bottom Bar) ----------
let topSearchInput = null;

function ensureShell() {
  if (document.querySelector('.shell')) return;
  topSearchInput = h('input', {
    type: 'search',
    placeholder: 'Search',
    'aria-label': 'Search library',
    enterKeyHint: 'search',
  });
  const searchClear = h('button.yt-search-clear', {
    type: 'button',
    hidden: true,
    'aria-label': 'Clear search',
    onclick() {
      topSearchInput.value = '';
      searchClear.hidden = true;
      topSearchInput.focus();
    },
  }, icon('close'));
  topSearchInput.addEventListener('input', () => {
    searchClear.hidden = !topSearchInput.value;
  });
  const searchForm = h('form.yt-search-form', {
    onsubmit(e) {
      e.preventDefault();
      const q = topSearchInput.value.trim();
      go(q ? `/search?q=${encodeURIComponent(q)}` : '/search');
    },
  },
    h('div.yt-search-input-wrap', topSearchInput, searchClear),
    h('button.yt-search-submit', { type: 'submit', 'aria-label': 'Search' }, icon('search')),
  );

  const menuToggle = h('button.icon-btn.yt-menu-btn', {
    type: 'button',
    'aria-label': 'Toggle navigation guide',
    onclick() {
      guideCollapsed = !guideCollapsed;
      store.set('guideCollapsed', guideCollapsed);
      document.querySelector('.shell')?.classList.toggle('guide-mini', guideCollapsed);
    },
  }, icon('menu'));

  const pairHeaderBtn = state.me?.local
    ? h('button.icon-btn.yt-top-action', {
        type: 'button',
        'aria-label': 'Pair a device',
        title: 'Pair a device',
        onclick: () => openPairDialog(),
      }, icon('qr'))
    : null;

  const topbar = h('header.yt-topbar',
    h('div.yt-top-left',
      menuToggle,
      h('a.yt-brand', { href: '#/' }, h('img', { src: '/icon.svg', alt: '' }), h('span', 'Rubicon')),
    ),
    h('div.yt-top-center', searchForm),
    h('div.yt-top-right',
      h('a.icon-btn.yt-mobile-search-btn', { href: '#/search', 'aria-label': 'Search' }, icon('search')),
      pairHeaderBtn,
      h('a.icon-btn.yt-top-action', { href: '#/settings', 'aria-label': 'Settings', title: 'Settings' }, icon('gear')),
    ),
  );

  const shell = h('div.shell', { class: guideCollapsed ? 'guide-mini' : undefined },
    topbar,
    h('nav.rail', { 'aria-label': 'Main' }),
    h('main.main', { id: 'main' }),
    h('div.watch-layer', { id: 'watch-layer', hidden: true }),
  );
  fill(app,
    h('a.skip-link', { href: '#main', onclick: (e) => { e.preventDefault(); routeFocus(document.querySelector('.main')); } }, 'Skip to content'),
    h('div.loadbar', { 'aria-hidden': 'true' }),
    shell,
  );
  renderRail();
}

function syncTopSearch(path, query) {
  if (!topSearchInput) return;
  if (path === '/search') {
    const q = query.get('q') ?? '';
    if (document.activeElement !== topSearchInput) topSearchInput.value = q;
  }
}

export async function refreshLibraries() {
  state.libraries = await api('/api/libraries');
  renderRail();
}

function renderRail() {
  const rail = document.querySelector('.rail');
  if (!rail) return;
  const primary = [
    h('a', { href: '#/', 'data-path': '/' }, icon('home'), h('span.rail-label', 'Home')),
    h('a', { href: '#/search', 'data-path': '/search' }, icon('search'), h('span.rail-label', 'Search')),
  ];
  const libraries = state.libraries.map((l) =>
    h('a', { href: `#/library/${l.id}`, 'data-path': `/library/${l.id}` },
      icon(l.type === 'movies' ? 'film' : 'tv'),
      h('span.rail-label', l.name),
      h('span.count', String(l.count)),
    ),
  );
  const settings = h('a', { href: '#/settings', 'data-path': '/settings' }, icon('gear'), h('span.rail-label', 'Settings'));
  const pair = state.me?.local
    ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openPairDialog(); } }, icon('qr'), h('span.rail-label', 'Pair a device'))
    : null;

  if (compactNavigation.matches) {
    fill(rail, primary,
      railDisclosure('Libraries', 'film', libraries.length ? libraries : [h('a', { href: '#/settings/libraries' }, 'Manage libraries')]),
      railDisclosure('More', 'gear', [settings, pair]),
    );
  } else {
    fill(rail,
      primary,
      libraries.length ? h('div.rail-divider') : null,
      libraries.length ? h('div.rail-group', 'Libraries') : null,
      libraries,
      h('div.rail-divider'),
      pair,
      settings,
    );
  }
  markRail(currentRoute().path);
}

function railDisclosure(label, glyph, links) {
  const trigger = h('summary', icon(glyph), h('span.rail-label', label));
  const panel = h('div.rail-menu', {
    onclick(e) {
      if (!e.target.closest('a') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      closeDisclosure(disclosure);
    },
  }, links);
  const disclosure = h('details', { onkeydown: dismissDisclosureOnEscape }, trigger, panel);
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
function showPairScreen(notice = '') {
  closeWatchLayer();
  if (mainCleanup) {
    try { mainCleanup(); } catch {}
    mainCleanup = null;
  }
  mainRouteKey = null;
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
        h('img', { src: '/icon.svg', alt: '', width: 52, height: 52 }),
        h('div', { style: { display: 'grid', gap: '8px' } },
          h('h1', 'Pair this browser'),
          h('p', 'Connect to the computer running Rubicon to watch here.'),
        ),
        h('ol.pair-steps',
          h('li', 'On that computer, choose ', h('strong', 'Pair a device'), ' in Rubicon’s top bar, sidebar, or Windows tray menu.'),
          h('li', 'Enter the 8-character code below, or open the pairing link in this browser.'),
        ),
        form,
      ),
    ),
  );
  code.focus();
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

  history.replaceState(null, '', location.pathname);
  state.me = null;
  document.title = 'Rubicon';
  const title = h('h1', { tabIndex: -1 }, 'Pairing complete');
  fill(app, h('div.auth', h('div.auth-card',
    h('img', { src: '/icon.svg', alt: '', width: 52, height: 52 }),
    title,
    h('p', 'Open Rubicon at this address or reuse your permanent pairing link in this browser next time.'),
    h('button.btn.primary.large', { type: 'button', onclick: () => start(me) }, 'Open library'),
    homeShortcutHelp({ atHome: true }),
  )));
  store.set('mobileSplashSeen', true);
  title.focus();
}

let redeeming = false;
async function redeemPairing(code) {
  if (redeeming) return;
  redeeming = true;
  history.replaceState(null, '', location.pathname);
  document.title = 'Rubicon';
  fill(app, h('div.auth', h('div.auth-card', h('img', { src: '/icon.svg', alt: '', width: 52, height: 52 }), h('h1', 'Pairing…'))));
  try {
    await api('/api/pair/redeem', { method: 'POST', body: { code } });
    await finishPairing(await api('/api/me'));
  } catch (err) {
    showPairScreen(err.message);
  } finally {
    redeeming = false;
  }
}

let librariesReady = Promise.resolve();

async function start(me) {
  state.me = me;
  fill(app);
  librariesReady = refreshLibraries();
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
    const splashSeen = touchDevice.matches && store.get('mobileSplashSeen', false);
    if (!splashSeen && store.get('splash', true)) return showSplash(me);
    await start(me);
  } catch (err) {
    fill(app, h('div.auth', h('div.auth-card', h('h1', 'Cannot reach the server'), h('p', err.message), h('button.btn', { onclick: boot }, 'Try again'))));
  }
}

function showSplash(me) {
  document.title = 'Rubicon';
  const enter = h('button.btn.primary.large', { type: 'button', onclick: () => start(me) }, 'Open library');
  fill(app,
    h('div.auth.splash',
      h('div.splash-card',
        h('img', { src: '/icon.svg', alt: '', width: 72, height: 72 }),
        h('h1', 'Rubicon'),
        enter,
      ),
    ),
  );
  if (touchDevice.matches) store.set('mobileSplashSeen', true);
  enter.focus();
}

const touchDevice = matchMedia('(hover: none) and (pointer: coarse)');

// ---------- Shared YouTube-Style Media Components ----------
export function emptyState(title, text, ...actions) {
  return h('div.empty', h('h2', title), text ? h('p', { style: { margin: 0 } }, text) : null, ...actions);
}

const IMAGE_RETRY_MS = [2000, 6000, 15000];
const LIBRARY_ARTWORK_CONCURRENCY = 2;

function art(src, label, { wide = true, progress = 0, watched = false, badge = null, durBadge = null, playable = false, eager = false, deferImage } = {}) {
  const img = h('img', { alt: '', loading: eager || deferImage ? 'eager' : 'lazy', decoding: 'async' });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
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
    watched ? h('span.seen', { title: 'Watched' }, icon('check')) : null,
    badge ? h('span.badge-count', { title: `${badge} unwatched` }, String(badge)) : null,
    durBadge ? h('span.yt-dur', durBadge) : null,
    progress > 0 && progress < 1 ? h('div.bar', h('i', { style: { width: `${(progress * 100).toFixed(1)}%` } })) : null,
  );
}

function avatarColor(name) {
  const palette = ['#c0392b', '#2980b9', '#27ae60', '#8e44ad', '#d35400', '#16a085', '#2c3e50', '#b83280'];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  return palette[Math.abs(hash) % palette.length];
}

function ytAvatar(name) {
  const label = (name || 'R').trim();
  return h('span.yt-avatar', { style: { background: avatarColor(label) }, 'aria-hidden': 'true' }, label.charAt(0).toUpperCase());
}

/** YouTube-style 16:9 video card with duration pill, red watch progress bar, circular avatar, and 2-line title. */
export function movieCard(m, deferImage, { playDirect = true, libraryLabel = null } = {}) {
  const href = playDirect ? watchHref(m) : `#/item/${m.id}`;
  const subParts = [libraryLabel || libraryName(m.libraryId), m.year, resolutionLabel(m.height)].filter(Boolean);
  const progress = m.duration ? m.position / m.duration : 0;
  const left = m.duration && m.position && !m.watched ? `${clock(m.duration - m.position)} left` : null;
  if (left) subParts.push(left);
  return h('div.yt-card-wrap',
    h('a.card.yt-card', { href },
      art(m.image, m.title, {
        wide: true,
        progress,
        watched: m.watched,
        durBadge: m.duration ? clock(m.duration) : null,
        playable: true,
        deferImage,
      }),
      h('div.yt-card-body',
        ytAvatar(m.title),
        h('div.yt-card-text',
          h('div.card-title', m.title),
          h('div.card-meta', subParts.join(' • ') || '\u00a0'),
        ),
      ),
    ),
    h('details.card-menu', { onkeydown: dismissDisclosureOnEscape },
      h('summary', { 'aria-label': `More options for ${m.title}` }, icon('dots')),
      h('div.yt-card-popover',
        h('a', { href: watchHref(m) }, icon('play'), m.position && !m.watched ? 'Resume' : 'Play'),
        h('a', { href: `#/item/${m.id}` }, icon('info'), 'Video details'),
      ),
    ),
  );
}

/** YouTube playlist-style card for TV Series. */
export function seriesCard(s, deferImage) {
  const left = s.episodes - s.watched;
  const durBadge = `${s.episodes} ep${s.episodes === 1 ? '' : 's'}`;
  return h('a.card.yt-card', { href: `#/series/${s.id}` },
    art(s.image, s.title, {
      wide: true,
      watched: left === 0 && s.episodes > 0,
      badge: left > 0 && s.watched > 0 ? left : null,
      durBadge,
      deferImage,
    }),
    h('div.yt-card-body',
      ytAvatar(s.title),
      h('div.yt-card-text',
        h('div.card-title', s.title),
        h('div.card-meta', [s.year, `${s.seasons || 1} season${(s.seasons || 1) === 1 ? '' : 's'}`, `${s.episodes} episode${s.episodes === 1 ? '' : 's'}`].filter(Boolean).join(' • ')),
      ),
    ),
  );
}

/** 16:9 YouTube card for continue watching, next up, and episodes. */
export function frameCard(it, { play = true } = {}) {
  const isEp = it.kind === 'episode';
  const title = isEp ? (it.seriesTitle ? `${it.seriesTitle}: ${it.title}` : it.title) : it.title;
  const metaParts = isEp
    ? [episodeCode(it), it.duration && it.position && !it.watched ? `${clock(it.duration - it.position)} left` : runtime(it.duration)]
    : [it.year, resolutionLabel(it.height), it.duration && it.position && !it.watched ? `${clock(it.duration - it.position)} left` : runtime(it.duration)];
  return h('div.yt-card-wrap',
    h('a.card.yt-card', { href: play ? watchHref(it) : `#/item/${it.id}` },
      art(it.image, title, {
        wide: true,
        progress: it.duration ? it.position / it.duration : 0,
        watched: it.watched,
        durBadge: it.duration ? clock(it.duration) : null,
        playable: play,
      }),
      h('div.yt-card-body',
        ytAvatar(isEp ? (it.seriesTitle || it.title) : it.title),
        h('div.yt-card-text',
          h('div.card-title', title),
          h('div.card-meta', metaParts.filter(Boolean).join(' • ')),
        ),
      ),
    ),
    h('details.card-menu', { onkeydown: dismissDisclosureOnEscape },
      h('summary', { 'aria-label': `More options for ${title}` }, icon('dots')),
      h('div.yt-card-popover',
        h('a', { href: watchHref(it) }, icon('play'), it.position && !it.watched ? 'Resume' : 'Play'),
        h('a', { href: isEp && it.seriesId ? `#/series/${it.seriesId}` : `#/item/${it.id}` }, icon('info'), isEp ? 'Open series' : 'Video details'),
      ),
    ),
  );
}

function watchHref(it) {
  return `#/watch/${it.id}${it.position && !it.watched ? `?t=${Math.floor(it.position)}` : ''}`;
}

let shelfSeq = 0;
function shelf(title, link, cards, cleanups = null) {
  const headingId = `shelf-${++shelfSeq}`;
  const track = h('div.row.frames', { role: 'list', 'aria-labelledby': headingId });
  for (const c of cards) track.append(h('div.slot', { role: 'listitem' }, c));
  const prev = h('button.shelf-btn', { type: 'button', 'aria-label': `Previous: ${title}`, disabled: true, onclick: () => page(-1) }, icon('left'));
  const next = h('button.shelf-btn', { type: 'button', 'aria-label': `Next: ${title}`, onclick: () => page(1) }, icon('right'));
  const nav = h('div.shelf-nav', prev, next);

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
      h('div.shelf-tools', link ? h('a.see-all', { href: link }, 'View all') : null, nav),
    ),
    track,
  );
}

// ---------- Home (YouTube Feed + Category Chips) ----------
async function homeView() {
  const data = await api('/api/home');
  const el = h('div.yt-home');

  if (!data.recent.length) {
    el.append(
      h('div.page-head', h('h1', 'Home')),
      emptyState('Add your first library', 'Point the server at a folder of movies or TV shows and it will index them.', h('a.btn.primary', { href: '#/settings/libraries' }, icon('plus'), 'Add a library')),
    );
    return { el };
  }

  const cleanups = [];
  let activeChip = 'all';

  const chips = [
    { key: 'all', label: 'All' },
    ...(data.continueWatching.length ? [{ key: 'continue', label: 'Continue watching' }] : []),
    ...(data.nextUp.length ? [{ key: 'next', label: 'Next up' }] : []),
    ...data.recent.map((r) => ({ key: `lib:${r.library.id}`, label: r.library.name })),
  ];

  const chipBar = h('div.yt-chips', { role: 'tablist', 'aria-label': 'Filter feed' });
  const chipRow = h('div.yt-chips-bar', chipBar, tileDensityButton());
  const feedHost = h('div.yt-feed');

  function renderFeed() {
    while (cleanups.length) cleanups.pop()();
    fill(chipBar, ...chips.map((c) =>
      h('button.yt-chip', {
        type: 'button',
        role: 'tab',
        'aria-selected': String(c.key === activeChip),
        class: c.key === activeChip ? 'active' : undefined,
        onclick: () => {
          activeChip = c.key;
          renderFeed();
        },
      }, c.label),
    ));

    const parts = [];
    if (activeChip === 'continue') {
      parts.push(h('div.yt-grid', data.continueWatching.map((x) => frameCard(x))));
    } else if (activeChip === 'next') {
      parts.push(h('div.yt-grid', data.nextUp.map((x) => frameCard(x))));
    } else if (activeChip.startsWith('lib:')) {
      const id = Number(activeChip.slice(4));
      const r = data.recent.find((x) => x.library.id === id);
      if (r) {
        const cards = r.items
          ? r.items.map((item) => movieCard(item, undefined, { libraryLabel: r.library.name }))
          : r.series.map((series) => seriesCard(series));
        parts.push(
          h('div.shelf-head',
            h('h2', r.library.name),
            h('a.see-all', { href: `#/library/${r.library.id}` }, 'Browse full library'),
          ),
          cards.length ? h('div.yt-grid', cards) : emptyState('Nothing here yet', 'This library has no indexed videos.'),
        );
      }
    } else {
      if (data.continueWatching.length) {
        parts.push(shelf('Continue watching', null, data.continueWatching.map((x) => frameCard(x)), cleanups));
      }
      if (data.nextUp.length) {
        parts.push(shelf('Next up', null, data.nextUp.map((x) => frameCard(x)), cleanups));
      }
      // YouTube-style unified multi-column feed of recently added videos across all libraries.
      const feedCards = [];
      for (const r of data.recent) {
        if (r.items) {
          for (const item of r.items) feedCards.push({ addedAt: item.addedAt ?? 0, el: movieCard(item, undefined, { libraryLabel: r.library.name }) });
        } else if (r.series) {
          for (const series of r.series) feedCards.push({ addedAt: series.addedAt ?? 0, el: seriesCard(series) });
        }
      }
      feedCards.sort((a, b) => b.addedAt - a.addedAt);
      if (feedCards.length) {
        parts.push(
          h('section.shelf',
            h('div.shelf-head', h('h2', 'Recently added')),
            h('div.yt-grid', feedCards.map((c) => c.el)),
          ),
        );
      }
    }

    if (!parts.length) {
      parts.push(emptyState('Your libraries are empty', 'Scanning may still be running. Check Settings → Libraries for progress.', h('a.btn', { href: '#/settings/libraries' }, 'Open libraries')));
    }
    fill(feedHost, ...parts);
    applyTileLayout(feedHost);
  }

  el.append(h('h1.visually-hidden', 'Home'), chipRow, feedHost);
  renderFeed();
  return { el, cleanup: () => { while (cleanups.length) cleanups.pop()(); } };
}

// ---------- Library ----------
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

const newSeed = () => Math.floor(Math.random() * 2 ** 32);

function shuffled(entries, seed) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const out = entries.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function sortEntries(entries, spec, dir, seed) {
  if (spec.shuffle) return shuffled(entries, seed);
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

function reorder(container, nodes) {
  const keep = new Set(nodes);
  for (const el of [...container.children]) if (!keep.has(el)) el.remove();
  const canMove = typeof container.moveBefore === 'function' && container.isConnected;
  for (const n of nodes) {
    if (canMove && n.parentNode === container) container.moveBefore(n, null);
    else container.append(n);
  }
}

async function libraryView({ params, query }) {
  const data = await api(`/api/libraries/${params[0]}`);
  const lib = data.library;
  const isMovies = lib.type === 'movies';
  const sorts = LIBRARY_SORTS[lib.type];
  const sortKey = `sort.${lib.id}`;
  const saved = store.get(sortKey, null);
  const wanted = ['sort', 'order', 'seed'].some((k) => query.has(k))
    ? { sort: query.get('sort'), order: query.get('order'), seed: query.get('seed') }
    : saved && typeof saved === 'object' ? saved : {};
  let spec = sorts.find((s) => s.key === wanted.sort) ?? sorts[0];
  let dir = ['asc', 'desc'].includes(wanted.order) ? wanted.order : spec.dir;
  const savedSeed = wanted.seed == null || wanted.seed === '' ? NaN : Number(wanted.seed);
  let seed = Number.isInteger(savedSeed) && savedSeed >= 0 && savedSeed < 2 ** 32 ? savedSeed : newSeed();

  const pendingImages = new WeakMap();
  const failedImages = new Map();
  const nearbyImages = new Set();
  const loadingImages = new Set();
  let active = true;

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

  const entries = (data.items ?? data.series).map((x, rank) => ({
    x,
    rank,
    title: x.title.toLowerCase(),
    node: isMovies ? movieCard(x, deferImage, { libraryLabel: lib.name }) : seriesCard(x, deferImage),
  }));
  let sorted = sortEntries(entries, spec, dir, seed);

  const grid = h('div.yt-grid', { class: mobileTileCols === 1 ? 'single-col' : undefined });
  const noMatches = emptyState('No matches', 'Clear the filter to see the whole library.');
  noMatches.hidden = true;
  const count = h('div.sub');
  const noun = (n) => (isMovies ? (n === 1 ? 'video' : 'videos') : n === 1 ? 'show' : 'shows');
  const filter = h('input', { type: 'search', placeholder: `Filter ${lib.name}`, 'aria-label': `Filter ${lib.name}` });
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const shown = q ? sorted.filter((e) => e.title.includes(q)) : sorted;
    reorder(grid, shown.map((e) => e.node));
    noMatches.hidden = !entries.length || shown.length > 0;
    grid.hidden = entries.length > 0 && shown.length === 0;
    for (const [img, load] of failedImages) {
      if (!grid.contains(img)) continue;
      failedImages.delete(img);
      deferImage(img, load);
    }
    count.textContent = `${shown.length} ${noun(shown.length)}`;
    return shown.length;
  };
  let filterFrame = 0;
  filter.addEventListener('input', () => {
    cancelAnimationFrame(filterFrame);
    filterFrame = requestAnimationFrame(draw);
  });

  const sortBy = h('select', { 'aria-label': 'Sort by' }, sorts.map((s) => h('option', { value: s.key, selected: s === spec }, s.label)));
  const order = h('select', { 'aria-label': 'Order' });
  const reshuffle = h('button.btn', {
    type: 'button',
    onclick() {
      seed = newSeed();
      resort();
    },
  }, icon('shuffle'), 'Shuffle again');
  const fillOrder = () => {
    order.hidden = !!spec.shuffle;
    reshuffle.hidden = !spec.shuffle;
    if (spec.shuffle) return;
    const dirs = spec.dir === 'asc' ? ['asc', 'desc'] : ['desc', 'asc'];
    fill(order, dirs.map((d, i) => h('option', { value: d, selected: d === dir }, spec.orders[i])));
  };
  const resort = () => {
    sorted = sortEntries(entries, spec, dir, seed);
    const n = draw();
    const qs = new URLSearchParams();
    if (spec !== sorts[0]) qs.set('sort', spec.key);
    if (spec.shuffle) qs.set('seed', String(seed));
    else if (dir !== spec.dir) qs.set('order', dir);
    updateEntry({}, `#/library/${lib.id}${qs.toString() ? `?${qs}` : ''}`);
    store.set(sortKey, { sort: spec.key, order: dir, seed: spec.shuffle ? seed : undefined });
    announce(spec.shuffle
      ? `Shuffled, ${n} ${noun(n)}`
      : `Sorted by ${spec.label.toLowerCase()}, ${spec.orders[dir === spec.dir ? 0 : 1].toLowerCase()}, ${n} ${noun(n)}`);
  };
  sortBy.addEventListener('change', () => {
    spec = sorts.find((s) => s.key === sortBy.value) ?? sorts[0];
    dir = spec.dir;
    if (spec.shuffle) seed = newSeed();
    fillOrder();
    resort();
  });
  order.addEventListener('change', () => {
    dir = order.value;
    resort();
  });
  fillOrder();
  draw();

  const el = h('div',
    h('div.page-head',
      h('div.yt-lib-head',
        ytAvatar(lib.name),
        h('div', h('h1', lib.name), count),
      ),
      h('div.toolbar', h('label.search-field.compact', icon('search'), filter), sortBy, order, reshuffle, tileDensityButton()),
    ),
    entries.length
      ? [grid, noMatches]
      : emptyState('This library is empty', lib.lastScanAt ? 'No videos were found in its folders.' : 'The first scan has not finished yet.', h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')),
  );
  return { el, cleanup() {
    active = false;
    cancelAnimationFrame(filterFrame);
    artworkObserver.disconnect();
    for (const img of loadingImages) img.removeAttribute('src');
    loadingImages.clear();
    nearbyImages.clear();
    failedImages.clear();
  } };
}

// ---------- Series (YouTube Playlist Style) ----------
async function seriesView({ params, query }) {
  const [data] = await Promise.all([api(`/api/series/${params[0]}`), librariesReady.catch(() => {})]);
  const s = data.series;
  const seasons = [...new Set(data.episodes.map((e) => e.season))];
  let current = query.has('season') ? Number(query.get('season')) : (data.nextUp?.season ?? seasons[0]);
  if (!seasons.includes(current)) current = seasons[0];

  const list = h('div.episodes');
  const tabs = h('div.seasons', { role: 'group', 'aria-label': 'Seasons' });
  const drawSeason = () => {
    fill(tabs,
      ...seasons.map((n) =>
        h('button', { type: 'button', 'aria-pressed': String(n === current), onclick: () => { current = n; drawSeason(); } }, seasonName(n)),
      ),
    );
    fill(list, ...data.episodes.filter((e) => e.season === current).map((e) => episodeRow(e, () => refresh())));
  };
  const refresh = async () => {
    const fresh = await api(`/api/series/${s.id}`);
    data.episodes = fresh.episodes;
    data.nextUp = fresh.nextUp;
    drawSeason();
    drawActions();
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
      h('button.btn', {
        type: 'button',
        async onclick() {
          await api(`/api/series/${s.id}/watched`, { method: 'POST', body: { watched: !allWatched } });
          toast(allWatched ? 'Marked as unwatched' : 'Marked as watched');
          refresh();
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
      h('div.title-layout.wide-art',
        art(s.image, s.title, { wide: true }),
        h('div.title-info',
          h('a.crumb', { href: `#/library/${s.libraryId}` }, libraryName(s.libraryId)),
          h('h1', s.title),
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
    seasons.length > 1 ? tabs : h('div', { style: { height: '24px' } }),
    list,
  );
  return { el };
}

function seasonName(n) {
  if (n === 0) return 'Specials';
  if (n === null || n === undefined) return 'Other';
  return `Season ${n}`;
}

function episodeRow(e, onChange) {
  const watching = e.position > 0 && !e.watched;
  const detailsHref = `#/item/${e.id}`;
  const watchedAction = e.watched ? 'Mark unwatched' : 'Mark watched';
  const metadata = [episodeCode(e), runtime(e.duration), watching ? `${clock(e.duration - e.position)} left` : null].filter(Boolean).join(' • ');
  const episodeInfo = () => [
    h('div.ep-title', e.title),
    h('div.muted.small', metadata),
  ];
  const setWatched = async () => {
    await api(`/api/items/${e.id}/watched`, { method: 'POST', body: { watched: !e.watched } });
    onChange();
  };
  const toggle = h('button.icon-btn', {
    type: 'button',
    title: watchedAction,
    'aria-label': `${watchedAction}: ${e.title}`,
    style: { color: e.watched ? 'var(--ok)' : 'var(--dim)' },
    onclick: setWatched,
  }, icon('check'));
  return h('div.episode',
    h('div.num', e.episode ?? '–'),
    h('a.ep-play', { href: watchHref(e), 'aria-label': `${watching ? 'Resume' : 'Play'} ${e.title}` },
      art(e.image, episodeCode(e) || e.title, {
        wide: true,
        progress: e.duration ? e.position / e.duration : 0,
        watched: e.watched,
        durBadge: e.duration ? clock(e.duration) : null,
        playable: true,
      }),
      h('div.ep-compact-info', episodeInfo()),
    ),
    h('a.ep-details', { href: watchHref(e) }, episodeInfo()),
    h('details.ep-options', { onkeydown: dismissDisclosureOnEscape },
      h('summary', { 'aria-label': `Options for ${e.title}` }, icon('dots')),
      h('div.ep-menu',
        h('a', { href: detailsHref }, 'Episode details'),
        h('button', { type: 'button', onclick: setWatched }, watchedAction),
      ),
    ),
    toggle,
  );
}

function backButton(fallback) {
  return h('button.btn.glass.page-back', {
    type: 'button',
    onclick: () => (canGoBack() ? history.back() : go(fallback, { replace: true })),
  }, icon('back'), 'Back');
}

function libraryName(id) {
  return state.libraries.find((l) => l.id === id)?.name ?? 'Library';
}

// ---------- Item Details ----------
async function itemView({ params }) {
  const [it] = await Promise.all([api(`/api/items/${params[0]}`), librariesReady.catch(() => {})]);
  const m = it.media;
  const isEp = it.kind === 'episode';
  const watchBtn = h('button.btn', {
    type: 'button',
    async onclick() {
      await api(`/api/items/${it.id}/watched`, { method: 'POST', body: { watched: !it.watched } });
      toast(it.watched ? 'Marked as unwatched' : 'Marked as watched');
      render();
    },
  }, icon('check'), it.watched ? 'Mark unwatched' : 'Mark watched');

  const resume = it.position > 0 && !it.watched;
  const actions = h('div.actions',
    resume ? h('a.btn.primary', { href: `#/watch/${it.id}?t=${Math.floor(it.position)}` }, icon('play'), `Resume from ${clock(it.position)}`) : null,
    h(resume ? 'a.btn' : 'a.btn.primary', { href: `#/watch/${it.id}` }, icon('play'), resume ? 'Play from start' : 'Play'),
    watchBtn,
  );

  const audio = m.audio.map((a) => [languageName(a.language), a.title, a.codec?.toUpperCase(), a.channels ? channels(a.channels) : null].filter(Boolean).join(', '));
  const subs = m.subtitles.map((s) => [languageName(s.language) ?? 'Unknown', s.title, s.forced ? 'forced' : null, s.external ? 'file' : null, s.kind === 'bitmap' ? 'picture' : null].filter(Boolean).join(', '));
  const el = h('div',
    h('section.title-page',
      h('div.backdrop', h('img', { src: it.image, alt: '' })),
      backButton(isEp && it.seriesId ? `/series/${it.seriesId}` : `/library/${it.libraryId}`),
      h('div.title-layout.wide-art',
        art(it.image, it.title, { wide: true, durBadge: it.duration ? clock(it.duration) : null }),
        h('div.title-info',
          isEp
            ? h('a.crumb', { href: `#/series/${it.seriesId}?season=${it.season ?? ''}` }, [it.seriesTitle, episodeCode(it)].filter(Boolean).join('  '))
            : h('a.crumb', { href: `#/library/${it.libraryId}` }, libraryName(it.libraryId)),
          h('h1', it.title),
          h('div.facts',
            it.year ? h('span', String(it.year)) : null,
            runtime(it.duration) ? h('span', runtime(it.duration)) : null,
            resolutionLabel(m.video?.height) ? h('span', resolutionLabel(m.video?.height)) : null,
            it.watched ? h('span', 'Watched') : null,
          ),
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
        h('dt', 'File'), h('dd', it.path ?? it.fileName),
        h('dt', 'Size'), h('dd', bytes(m.size)),
        h('dt', 'Video'), h('dd', m.video ? [m.video.codec?.toUpperCase(), m.video.width && `${m.video.width}×${m.video.height}`, m.video.pixFmt?.includes('10') ? '10-bit' : null].filter(Boolean).join(', ') : 'None'),
        h('dt', 'Audio'), h('dd', audio.length ? audio.join(' / ') : 'None'),
        h('dt', 'Subtitles'), h('dd', subs.length ? subs.join(' / ') : 'None'),
      ),
    ),
  );
  return { el };
}

function channels(n) {
  return { 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[n] ?? `${n} ch`;
}

// ---------- Search (YouTube Search Results List) ----------
function searchResultRow(item, kind) {
  const isSeries = kind === 'series';
  const href = isSeries ? `#/series/${item.id}` : watchHref(item);
  const title = kind === 'episode' && item.seriesTitle ? `${item.seriesTitle} — ${item.title}` : item.title;
  const meta = isSeries
    ? [item.year, `${item.episodes} episode${item.episodes === 1 ? '' : 's'}`, `${item.seasons || 1} season${(item.seasons || 1) === 1 ? '' : 's'}`]
    : [kind === 'episode' ? episodeCode(item) : libraryName(item.libraryId), item.year, runtime(item.duration), resolutionLabel(item.height)];
  return h('a.yt-search-row', { href },
    art(item.image, title, {
      wide: true,
      progress: !isSeries && item.duration ? item.position / item.duration : 0,
      watched: isSeries ? item.watched >= item.episodes && item.episodes > 0 : item.watched,
      durBadge: isSeries ? `${item.episodes} eps` : (item.duration ? clock(item.duration) : null),
      playable: !isSeries,
    }),
    h('div.yt-search-info',
      h('div.yt-search-title', title),
      h('div.yt-search-meta', meta.filter(Boolean).join(' • ')),
      h('div.yt-search-channel', ytAvatar(isSeries ? item.title : (item.seriesTitle || libraryName(item.libraryId))),
        h('span', isSeries ? 'TV Series' : (item.seriesTitle || libraryName(item.libraryId)))),
    ),
  );
}

async function searchView({ query }) {
  const q = query.get('q') ?? '';
  const input = h('input', { type: 'search', value: q, placeholder: 'Search movies, shows, or episodes', 'aria-label': 'Search', autofocus: true, enterKeyHint: 'search' });
  const results = h('div');
  const hint = () => h('p.muted.search-hint', 'Search by title across every library.');
  let timer;
  const run = async () => {
    const term = input.value.trim();
    if (topSearchInput && document.activeElement !== topSearchInput) topSearchInput.value = term;
    updateEntry({}, `#/search${term ? `?q=${encodeURIComponent(term)}` : ''}`);
    if (!term) return fill(results, hint());
    const data = await api(`/api/search?q=${encodeURIComponent(term)}`);
    if (term !== input.value.trim()) return;
    const rows = [
      ...data.movies.map((m) => searchResultRow(m, 'movie')),
      ...data.series.map((s) => searchResultRow(s, 'series')),
      ...data.episodes.map((e) => searchResultRow(e, 'episode')),
    ];
    const total = rows.length;
    fill(results, total
      ? h('div.yt-search-list', rows)
      : emptyState(`Nothing matches “${term}”`, 'Check the spelling, or try part of the title.'));
    announce(total ? `${total} result${total === 1 ? '' : 's'}` : 'No results');
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 200);
  });
  const el = h('div.yt-search-page',
    h('div.page-head', h('h1', 'Search')),
    h('label.search-field', icon('search'), input),
    results,
  );
  if (q) await run();
  else fill(results, hint());
  return { el, cleanup: () => clearTimeout(timer) };
}

boot();
