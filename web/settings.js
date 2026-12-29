import { api, confirmDialog, emptyState, fill, h, icon, libraryCount, libraryIcon, store, toast, uid } from './lib.js';
import { createColumnToggle } from './columns.js';
import { go, refreshLibraries, state } from './nav.js';
import { homeShortcutHelp, openPairDialog } from './pair.js';
import { appearanceTab } from './preferences.js';
import { chooseStorage } from './storage.js';
import { setLibraryHidden } from './hide.js';
import { lockedFoldersTab, lockedNote, lockedStatusChip, lockLibrary, lockRemindersEnabled, lockState, onLockChange, onLockStatus } from './lock.js';
import { copyChip, draftInput, sectionHeader, selectControl, settingCard, settingRow, statusPill, stepper, switchRow } from './settings-ui.js';

// Devices comes first, and is where Settings opens, so paired devices are easy to check.
const NAV_GROUPS = [
  {
    label: 'General',
    items: [
      { id: 'devices', label: 'Devices', icon: 'laptop' },
      { id: 'appearance', label: 'Appearance', icon: 'palette' },
      { id: 'locks', label: 'Locked folders', icon: 'lock' },
    ],
  },
  {
    label: 'Media',
    items: [
      { id: 'libraries', label: 'Libraries', icon: 'film' },
      { id: 'drives', label: 'Storage', icon: 'drive' },
    ],
  },
  {
    label: 'Playback',
    items: [
      { id: 'playback', label: 'Playback', icon: 'quality' },
      { id: 'captions', label: 'Subtitles', icon: 'cc' },
      { id: 'language', label: 'Translation', icon: 'translate' },
    ],
  },
  {
    label: 'System',
    items: [
      { id: 'tailscale', label: 'Tailscale', icon: 'link' },
      { id: 'server', label: 'Server', icon: 'server' },
    ],
  },
];

const TABS = NAV_GROUPS.flatMap((g) => g.items);

/** Sections made only of server settings, which a device that can watch but not manage has no use for. */
const MANAGER_TABS = new Set(['playback', 'language', 'tailscale', 'server']);
const tabShown = (id) => Boolean(state.me?.canManage) || !MANAGER_TABS.has(id);

/** What the Settings search finds. `target` is the id of the row or section it scrolls to. */
const SEARCH_INDEX = [
  { tab: 'devices', target: 'set-paired', title: 'Paired devices', keywords: 'manage permission access pair qr code link phone tablet browser unpair remove' },
  { tab: 'devices', target: 'set-autoplay', title: 'Autoplay next video', keywords: 'next episode continuous playback' },
  { tab: 'devices', target: 'set-splash', title: 'Privacy screen', keywords: 'splash hide cover welcome open' },
  { tab: 'appearance', target: 'set-theme', title: 'Theme', keywords: 'dark light oled black system auto color mode' },
  { tab: 'appearance', target: 'set-accent', title: 'Accent color', keywords: 'amber sky mint rose highlight' },
  { tab: 'appearance', target: 'set-density', title: 'Poster size', keywords: 'library layout density grid compact comfortable large' },
  { tab: 'appearance', target: 'set-badges', title: 'Quality badges', keywords: 'hdr 4k resolution subtitle tags' },
  { tab: 'appearance', target: 'set-previews', title: 'Animated previews', keywords: 'hover clip gif video' },
  { tab: 'appearance', target: 'set-modelTurntables', title: 'Spinning model thumbnails', keywords: '3d turntable animation gif cover rotation' },
  { tab: 'appearance', target: 'set-reduceMotion', title: 'Reduce motion', keywords: 'animation transitions accessibility' },
  { tab: 'locks', title: 'Locked folders and PINs', keywords: 'pin hide private password forgot reset unlock lock now' },
  { tab: 'locks', target: 'set-lock-reminders', title: 'Show locked-folder reminders', keywords: 'badge banner indicator discreet hidden locked folder alert notice' },
  { tab: 'libraries', title: 'Media libraries', keywords: 'movies shows tv photos 3d models blender scan add folder lock hide hidden show' },
  { tab: 'drives', target: 'set-mount-drive', title: 'Mount drive', keywords: 'mounted disk unmount external nas network share folder path' },
  { tab: 'drives', target: 'set-synced-drives', title: 'Synced drives', keywords: 'drive sync tailscale remote network systems', manager: true },
  { tab: 'tailscale', title: 'Tailscale & drive sync', keywords: 'tailscale tailnet vpn sync drives systems peers remote network mesh' },
  { tab: 'playback', target: 'set-encoder', title: 'Hardware conversion', keywords: 'transcode transcoding gpu nvenc nvidia intel qsv quick sync vaapi amd amf videotoolbox cpu processor encoder' },
  { tab: 'playback', target: 'set-transcodes', title: 'Streams converting at once', keywords: 'concurrent max transcodes limit simultaneous' },
  { tab: 'playback', target: 'set-upscale', title: 'Upscale low-resolution video', keywords: 'upscaling 1080p 1440p 4k 2160p preset target super resolution gpu quality anime cinematic sharp' },
  { tab: 'captions', target: 'set-captions', title: 'Automatic movie captions', keywords: 'whisper auto speech text model ggml', manager: true },
  { tab: 'captions', target: 'set-subtitles', title: 'Subtitle appearance', keywords: 'cc font size opacity background raise lift position style' },
  { tab: 'language', target: 'set-english', title: 'Show titles in English', keywords: 'translate japanese chinese korean cyrillic language' },
  { tab: 'language', target: 'set-model', title: 'Local model', keywords: 'local model llama llama.cpp hermes llm endpoint openai translate translation' },
  { tab: 'server', target: 'set-updates', title: 'Software updates', keywords: 'version git commit automatic reload' },
  { tab: 'server', target: 'set-scan', title: 'Rescan libraries', keywords: 'scan interval minutes schedule automatic' },
  { tab: 'server', target: 'set-scan-idle', title: 'Scan only when PC is idle', keywords: 'idle scan automatic background cpu busy activity 3d' },
  { tab: 'server', target: 'set-organize', title: 'Organize show folders', keywords: 'episodes tv shows subfolders move' },
  { tab: 'server', target: 'set-programs', title: 'Program paths', keywords: 'ffmpeg ffprobe blender executable binary advanced' },
  { tab: 'server', target: 'set-system', title: 'System', keywords: 'ffmpeg ffprobe status health node platform data folder port address' },
];

const tabMeta = (id) => TABS.find((t) => t.id === id);

/** The setting a search result asked for, shown once its page is on screen. */
let pendingTarget = null;

function reveal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: el.offsetHeight > innerHeight / 2 ? 'start' : 'center' });
  el.focus({ preventScroll: true });
  el.classList.add('is-found');
  el.addEventListener('blur', () => el.classList.remove('is-found'), { once: true });
}

export async function settingsView({ params }) {
  const tab = params[0] ?? TABS[0].id;
  if (!tabMeta(tab) || !tabShown(tab)) {
    go(`/settings/${TABS[0].id}`, { replace: true });
    return {};
  }
  const view = {
    libraries: librariesTab,
    drives: drivesTab,
    devices: devicesTab,
    appearance: appearanceTab,
    locks: () => lockedFoldersTab({ libraries: state.libraries, canManage: Boolean(state.me?.canManage) }),
    tailscale: tailscaleTab,
  }[tab] ?? (() => serverTab(tab));

  const out = await view();
  const lockCountBadge = h('span.s-nav-count', { hidden: true });
  const syncLockBadge = () => {
    const open = lockState.unlocked?.length || 0;
    const locked = lockState.lockedCount || 0;
    if (open > 0) {
      lockCountBadge.hidden = false;
      lockCountBadge.textContent = String(open);
      lockCountBadge.dataset.tone = 'ok';
      lockCountBadge.title = `${open} unlocked on this device`;
    } else if (locked > 0 && lockRemindersEnabled()) {
      lockCountBadge.hidden = false;
      lockCountBadge.textContent = String(locked);
      lockCountBadge.dataset.tone = 'warn';
      lockCountBadge.title = `${locked} locked folder${locked === 1 ? '' : 's'} hidden`;
    } else {
      lockCountBadge.hidden = true;
      lockCountBadge.textContent = '';
      delete lockCountBadge.dataset.tone;
      lockCountBadge.removeAttribute('title');
    }
  };
  syncLockBadge();
  const unsubLockBadge = onLockStatus(syncLockBadge);
  const libCount = state.libraries?.length;

  const nav = h('nav.s-nav', { 'aria-label': 'Settings sections' },
    NAV_GROUPS.map((group) => ({ ...group, items: group.items.filter((item) => tabShown(item.id)) })).filter((group) => group.items.length).map((group) => h('div.s-nav-group',
      h('div.s-nav-group-label', group.label),
      group.items.map((item) => h('a.s-nav-item', {
        href: `#/settings/${item.id}`,
        'aria-current': item.id === tab ? 'page' : undefined,
        'data-tab': item.id,
      },
        icon(item.icon),
        h('span.s-nav-label', item.label),
        item.id === 'locks' ? lockCountBadge : (item.id === 'libraries' && libCount ? h('span.s-nav-count', String(libCount)) : null),
      )),
    )),
  );
  const search = settingsSearch(tab, nav);
  let asideCollapsed = Boolean(store.get('col.settings.left', false));

  const aside = h('aside.settings-aside');
  const setAsideCollapsed = (next) => {
    asideCollapsed = Boolean(next);
    store.set('col.settings.left', asideCollapsed);
    el.classList.toggle('left-collapsed', asideCollapsed);
    aside.classList.toggle('is-collapsed', asideCollapsed);
    aside.dataset.collapsed = asideCollapsed ? 'true' : 'false';
    asideToggle.sync(asideCollapsed);
  };
  const asideToggle = createColumnToggle({
    side: 'left',
    label: 'settings sidebar',
    collapsed: asideCollapsed,
    onToggle: () => setAsideCollapsed(!asideCollapsed),
  });
  const asideHead = h('div.u-col-head.s-aside-head',
    h('span.u-col-title', icon('gear'), h('span', 'Settings')),
    asideToggle.el,
  );
  const asideRailBtn = h('button.u-col-rail-btn.s-aside-rail-btn', {
    type: 'button',
    'aria-label': 'Expand Settings',
    title: 'Expand Settings',
    onclick: () => setAsideCollapsed(false),
  }, icon('chevronsRight'), h('span.u-col-rail-ico', icon('gear')), h('span.u-col-rail-label', 'Settings'));
  const asideFoot = h('div.s-aside-foot',
    h('a.s-aside-back', { href: '#/' }, icon('back'), h('span', 'Back to Rubicon')),
    h('span.s-aside-hint', h('kbd', '/'), ' Search'),
  );
  aside.append(asideHead, asideRailBtn, h('div.s-aside-body',
    h('div.phone-settings-title', h('span', 'Settings'),
      h('select', {
        'aria-label': 'Jump to section',
        onchange: (e) => go('/settings/' + e.target.value),
      }, TABS.filter(item => tabShown(item.id)).map(item =>
        h('option', { value: item.id, selected: tab === item.id }, item.label)))),
    search.el, nav, asideFoot));

  const el = h('div.settings-shell',
    aside,
    h('div.settings-body',
      h('header.s-topbar',
        h('div.s-topbar-left',
          h('span.s-section-icon', icon(tabMeta(tab).icon)),
          h('h1', h('span.s-crumb', 'Settings'), ' ', icon('chevron'), ' ', tabMeta(tab).label),
        ),
        h('div.s-topbar-right', tab === 'locks' ? null : lockedStatusChip()),
      ),
      h('div.s-content', out.el),
    ),
  );
  el.classList.toggle('left-collapsed', asideCollapsed);
  aside.classList.toggle('is-collapsed', asideCollapsed);
  aside.dataset.collapsed = asideCollapsed ? 'true' : 'false';

  const onSearchSlash = (e) => {
    if (e.key === '/' && asideCollapsed) setAsideCollapsed(false);
  };
  document.addEventListener('keydown', onSearchSlash, true);

  return {
    el,
    onShown() {
      // On small tablets, center the current section in the scrolling strip.
      const current = nav.querySelector('[aria-current="page"]');
      nav.scrollLeft = current.offsetLeft - (nav.clientWidth - current.offsetWidth) / 2;
      if (pendingTarget) reveal(pendingTarget);
      pendingTarget = null;
    },
    cleanup() {
      document.removeEventListener('keydown', onSearchSlash, true);
      unsubLockBadge();
      search.cleanup();
      out.cleanup?.();
    },
  };
}

/** The search box above the sections. Its results take the place of `nav` while there is a query. */
function settingsSearch(tab, nav) {
  const listId = uid('settings-results');
  let hits = [];
  let active = 0;

  const input = h('input', {
    type: 'text',
    placeholder: 'Search',
    role: 'combobox',
    'aria-label': 'Search settings',
    'aria-autocomplete': 'list',
    'aria-controls': listId,
    'aria-expanded': 'false',
    autocomplete: 'off',
    spellcheck: 'false',
    oninput: () => { active = 0; draw(); },
    onkeydown(e) {
      if (e.isComposing) return;
      if (e.key === 'Escape' && input.value) clear();
      else if (e.key === 'ArrowDown' && hits.length) mark((active + 1) % hits.length);
      else if (e.key === 'ArrowUp' && hits.length) mark((active - 1 + hits.length) % hits.length);
      else if (e.key === 'Enter' && hits.length) results.children[active].click();
      else return;
      e.preventDefault();
    },
  });
  const key = h('kbd', { 'aria-hidden': 'true' }, '/');
  const clearBtn = h('button.s-search-clear', { type: 'button', 'aria-label': 'Clear settings search', hidden: true, onclick: () => clear() }, icon('close'));
  const results = h('div.s-search-results', { id: listId, role: 'listbox', 'aria-label': 'Matching settings', hidden: true });
  const none = h('p.s-search-none', { role: 'status', hidden: true }, 'No settings found');

  function clear() {
    input.value = '';
    draw();
    input.focus();
  }

  function mark(i) {
    active = i;
    [...results.children].forEach((el, n) => el.setAttribute('aria-selected', String(n === active)));
    results.children[active].scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', results.children[active].id);
  }

  function draw() {
    const terms = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    hits = terms.length ? SEARCH_INDEX.filter((item) => {
      if (!tabShown(item.tab) || (item.manager && !state.me?.canManage)) return false;
      const text = `${item.title} ${item.keywords} ${tabMeta(item.tab).label}`.toLowerCase();
      return terms.every((t) => text.includes(t));
    }) : [];
    // Titles that match come before settings found by a keyword.
    const inTitle = (item) => terms.every((t) => item.title.toLowerCase().includes(t));
    hits.sort((x, y) => inTitle(y) - inTitle(x));
    nav.hidden = key.hidden = terms.length > 0;
    clearBtn.hidden = !terms.length;
    results.hidden = !hits.length;
    none.hidden = !terms.length || hits.length > 0;
    input.setAttribute('aria-expanded', String(hits.length > 0));
    input.removeAttribute('aria-activedescendant');
    fill(results, hits.map((item, i) => h('a.s-search-hit', {
      id: `${listId}-${i}`,
      href: `#/settings/${item.tab}`,
      role: 'option',
      tabIndex: -1,
      onclick(e) {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (item.tab !== tab) {
          pendingTarget = item.target ?? null;
          return;
        }
        e.preventDefault();
        clear();
        if (item.target) reveal(item.target);
      },
    },
      icon(tabMeta(item.tab).icon),
      h('span', h('span.s-search-hit-title', item.title), h('span.s-search-hit-tab', tabMeta(item.tab).label)),
    )));
    if (hits.length) mark(active);
  }

  // "/" jumps to the search box, as long as nothing else is taking the typing.
  const onKey = (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    if (document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select')) return;
    e.preventDefault();
    input.focus();
    input.select();
  };
  window.addEventListener('keydown', onKey);

  return {
    el: h('div.s-search', h('div.s-search-box', icon('search'), input, key, clearBtn), results, none),
    cleanup: () => window.removeEventListener('keydown', onKey),
  };
}

// ---------- Libraries ----------
async function librariesTab() {
  const manage = Boolean(state.me?.canManage);
  const panel = h('div.panel');
  const status = h('div');
  const translateStatus = h('div');
  let timer;
  let translateTimer;
  let scanClosed = false;

  const draw = async (opts) => {
    const libs = await api('/api/libraries', opts);
    state.libraries = libs;
    refreshLibraries(opts).catch(() => {});
    const hiddenCount = libs.filter((l) => l.hidden).length;
    fill(panel,
      sectionHeader({
        title: 'Libraries',
        subtitle: 'Folders on the server that Rubicon shows as movies, TV shows, photos or 3D models.',
        scope: 'server',
      }),
      lockedNote({ context: 'libraries' }),
      status,
      translateStatus,
      settingCard({
        title: 'Libraries',
        badge: hiddenCount ? statusPill('muted', `${hiddenCount} hidden`) : null,
        description: libs.length ? 'Hide leaves a library out of the side bar, Home, Search and Watchlist on every device. Anyone can show it again here. To keep it private, use Lock.' : null,
        action: libs.length ? [
          h('button.btn.small.ghost', { type: 'button', onclick: scanAll }, icon('refresh'), 'Scan all'),
          manage && h('button.btn.small.ghost', { type: 'button', onclick: translateAll, title: 'Translate titles in other languages to English, on this computer' }, icon('translate'), 'Translate'),
          manage && h('button.btn.small', { type: 'button', onclick: () => editLibrary(null, draw) }, icon('plus'), 'Add library'),
        ] : null,
      },
        libs.length
          ? libs.map((l) => h('div.list-item', { class: l.hidden ? 'is-hidden-library' : undefined },
              h('div.s-icon-tile', icon(libraryIcon(l.type))),
              h('div.grow.s-item-body',
                h('div.s-item-title', l.name, l.locked ? statusPill('accent', 'Unlocked') : null, l.hidden ? statusPill('muted', 'Hidden') : null),
                h('div.s-row-desc', [
                  LIBRARY_TYPE_LABELS[l.type] ?? l.type,
                  libraryCount(l),
                  l.lastScanAt ? `Scanned ${ago(l.lastScanAt)}` : 'Not scanned yet',
                ].join(' · ')),
                l.wholeComputer
                  ? h('div.s-path', 'This whole computer')
                  : l.paths.map((p) => h('div.s-path.s-mono', p)),
              ),
              h('div.s-item-actions',
                h('button.btn.small', { type: 'button', 'data-hide': l.id, 'aria-label': `${l.hidden ? 'Show' : 'Hide'} ${l.name}`, onclick: () => toggleHidden(l) }, icon(l.hidden ? 'eye' : 'eyeOff'), l.hidden ? 'Show' : 'Hide'),
                h('button.btn.small', { type: 'button', 'aria-label': `Scan ${l.name}`, onclick: () => scanOne(l) }, 'Scan'),
                manage && h('button.btn.small', { type: 'button', 'aria-label': `Edit ${l.name}`, onclick: () => editLibrary(l, draw) }, 'Edit'),
                h('button.btn.small', { type: 'button', 'aria-label': l.locked ? `Lock ${l.name} again` : `Lock ${l.name}`, onclick: () => lockLibrary(l) }, icon('lock'), 'Lock'),
                manage && h('button.btn.small.danger', { type: 'button', 'aria-label': `Remove ${l.name}`, onclick: () => removeLibrary(l) }, 'Remove'),
              ),
            ))
          : emptyState(
              'No libraries yet',
              manage
                ? 'Add a folder of movies, TV shows, photos or 3D models. For shows, use one folder per show with season folders inside, like Shows/Severance/Season 1.'
                : 'Libraries are added on the computer running Rubicon.',
              manage && h('button.btn.primary', { type: 'button', onclick: () => editLibrary(null, draw) }, icon('plus'), 'Add library'),
            ),
      ),
    );
  };

  // Drawing the list again replaces the button that was pressed, so put focus back on it.
  const toggleHidden = (l) => setLibraryHidden(l, !l.hidden, {
    async after() {
      await draw();
      panel.querySelector(`[data-hide="${l.id}"]`)?.focus({ preventScroll: true });
    },
  });

  const scanAll = async () => {
    try {
      await api('/api/scan', { method: 'POST' });
      poll();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  // Turns English titles on the first time, then translates whatever has no English version yet.
  const translateAll = async () => {
    try {
      const { config } = await api('/api/settings');
      if (!config.translateTitles) await api('/api/settings', { method: 'PUT', body: { translateTitles: true } });
      await api('/api/translate', { method: 'POST' });
      pollTranslate(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  let translating = false;
  let translateChecked = false;
  let translateSeq = 0;
  const pollTranslate = async (asked = false) => {
    clearTimeout(translateTimer);
    if (scanClosed || document.hidden) return;
    const seq = ++translateSeq;
    let t;
    try {
      t = await api('/api/translate');
    } catch {
      return;
    }
    if (scanClosed || seq !== translateSeq) return;
    translateChecked = true;
    fill(translateStatus, translationStatus(t, asked || translating));
    if (t.running) {
      translating = true;
      if (!document.hidden) translateTimer = setTimeout(() => pollTranslate(), 1500);
    } else if (translating) {
      translating = false;
      refreshLibraries({ background: true }).catch(() => {});
    }
  };

  const scanOne = async (l) => {
    try {
      await api(`/api/libraries/${l.id}/scan`, { method: 'POST' });
      poll();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  const removeLibrary = async (l) => {
    const ok = await confirmDialog({
      title: `Remove ${l.name}?`,
      text: 'Your files stay on disk, but the watch history for this library is lost.',
      confirm: 'Remove library',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/libraries/${l.id}`, { method: 'DELETE' });
      toast(`Removed ${l.name}`);
      await draw();
      poll();
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  let wasRunning = false;
  let scanSeq = 0;
  const poll = async () => {
    clearTimeout(timer);
    if (scanClosed || document.hidden) return;
    const seq = ++scanSeq;
    let s;
    try {
      s = await api('/api/scan');
    } catch {
      return;
    }
    if (scanClosed || seq !== scanSeq) return;
    fill(status, scanStatus(s));
    if (s.running) {
      wasRunning = true;
    } else if (wasRunning) {
      wasRunning = false;
      draw({ background: true });
    }
    if (!document.hidden) timer = setTimeout(poll, s.running ? 1500 : 10000);
  };

  const onVisibility = () => {
    if (scanClosed) return;
    if (document.hidden) {
      clearTimeout(timer);
      clearTimeout(translateTimer);
    } else {
      poll();
      if (translating || !translateChecked) pollTranslate();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  const unsubLock = onLockChange(() => draw());
  await draw();
  poll();
  pollTranslate();
  return {
    el: panel,
    cleanup: () => {
      scanClosed = true;
      clearTimeout(timer);
      clearTimeout(translateTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      unsubLock();
    },
  };
}

const LIBRARY_TYPE_LABELS = {
  movies: 'Movies',
  shows: 'TV shows',
  photos: 'Photos',
  models: '3D models',
};

const LIBRARY_TYPE_OPTIONS = [
  { value: 'movies', label: 'Movies', icon: 'film', hint: 'Feature films & videos' },
  { value: 'shows', label: 'TV shows', icon: 'tv', hint: 'Seasons & episodes' },
  { value: 'photos', label: 'Photos', icon: 'image', hint: 'Folders as albums' },
  { value: 'models', label: '3D models', icon: 'cube', hint: 'GLB, STL, OBJ & Blend' },
];

/** Progress of translating titles. Stays out of the way until a run has happened or was asked for. */
function translationStatus(t, asked) {
  if (!t.running && !t.finishedAt && !asked) return null;
  const plural = (n) => `${n} title${n === 1 ? '' : 's'}`;
  return h('div.status.s-banner',
    h('div.s-banner-row',
      statusPill(t.error ? 'bad' : t.running ? 'accent' : 'ok', t.error ? 'Translation error' : t.running ? 'Translating' : 'Translated'),
      t.running
        ? h('span', `${t.done} of ${t.total} titles`)
        : t.error
          ? null
          : h('span.muted.small', t.pending
            ? `${plural(t.translated)} in English, ${t.pending} still to translate.`
            : `All titles in other languages are in English (${plural(t.translated)}).`),
    ),
    t.running ? h('progress', { max: Math.max(1, t.total), value: t.done }) : null,
    t.error ? h('div.err', t.error) : null,
  );
}

function scanStatus(s) {
  // A finished scan with no libraries left is noise next to "No libraries yet".
  if (!s.running && (!s.finishedAt || !state.libraries.length)) return null;
  const errors = s.errors.slice(-5).map(shortScanError);
  const offlineRoots = s.roots.filter((root) => root.state === 'offline' || root.state === 'confirmationRequired');
  return h('div.status.s-banner',
    h('div.s-banner-row',
      statusPill(s.running ? 'accent' : (errors.length || offlineRoots.length) ? 'warn' : 'ok',
        s.running ? `Scanning ${s.libraryName ?? ''}`.trim() : 'Last scan'),
      s.running
        ? h('span', `${s.processed} of ${s.found} files checked`)
        : h('span.muted.small', `Finished ${new Date(s.finishedAt * 1000).toLocaleTimeString()} · ${s.added} added, ${s.removed} removed`),
    ),
    s.running ? h('progress', { max: Math.max(1, s.found), value: s.processed }) : null,
    ...offlineRoots.map((root) => h('div.err', `${root.root} · ${root.reason}`)),
    errors.length ? h('div.err', `${s.errors.length} problem${s.errors.length === 1 ? '' : 's'}. Latest:`, h('br'), errors.join('\n')) : null,
  );
}

/** Keep the file name; drop absolute paths (including ones ffprobe echoes into the message). */
function shortScanError(line) {
  const sep = line.indexOf(': ');
  if (sep < 0) return line;
  const where = line.slice(0, sep);
  if (!where.includes('/') && !where.includes('\\')) return line;
  const base = where.replace(/\\/g, '/').split('/').pop();
  let msg = line.slice(sep + 2);
  if (msg.includes(where)) msg = msg.split(where).join(base);
  // "ffprobe failed (1): Broken File.mkv: Invalid data…" → keep the useful tail.
  const echoed = `${base}: `;
  const i = msg.lastIndexOf(echoed);
  if (i >= 0) msg = msg.slice(i + echoed.length);
  return `${base}: ${msg}`;
}

export function editLibrary(lib, onSaved) {
  const name = h('input', { type: 'text', value: lib?.name ?? '', required: true, placeholder: 'Movies' });
  let selectedType = lib?.type ?? 'movies';
  const typeGroupName = uid('lib-type');
  const typeCards = LIBRARY_TYPE_OPTIONS.map((opt) => {
    const radio = h('input', {
      type: 'radio',
      name: typeGroupName,
      value: opt.value,
      checked: opt.value === selectedType,
      disabled: !!lib,
      onchange() {
        selectedType = opt.value;
        syncKind();
      },
    });
    return h('label.s-type-card', { class: lib ? 'is-locked' : undefined },
      radio,
      h('span.s-icon-tile', icon(opt.icon)),
      h('span.s-type-card-copy',
        h('strong', opt.label),
        h('span.muted.small', opt.hint),
      ),
    );
  });

  const paths = h('div.path-list');
  const wholeHelp = h('span');
  const { row: wholeRow, input: whole } = switchRow({
    label: 'Search this whole computer',
    description: wholeHelp,
    checked: !!lib?.wholeComputer,
    onchange: () => syncKind(),
  });

  const addPath = (value = '') => {
    const input = h('input', { type: 'text', value, placeholder: 'Server folder path', 'aria-label': 'Folder path', autocapitalize: 'off', spellcheck: 'false' });
    const row = h('div.form-row',
      input,
      h('button.btn', { type: 'button', async onclick() {
        const folder = await chooseStorage({ title: 'Choose a folder', button: 'Use this folder', libraries: state.libraries, startPath: input.value });
        if (folder) input.value = folder;
      } }, icon('folder'), 'Browse'),
      h('button.btn.ghost', { type: 'button', 'aria-label': 'Remove folder', onclick: () => { row.remove(); if (!paths.children.length) addPath(); } }, 'Remove'),
    );
    paths.append(row);
  };
  (lib?.paths?.length ? lib.paths : ['']).forEach(addPath);

  const error = h('p.error-text', { role: 'alert' });
  const dropZone = window.rubiconFolderDrop ? h('div.folder-drop.muted.small', {
    'data-library-folder-drop': '',
    ondragover(event) {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      dropZone.classList.add('drag-over');
    },
    ondragleave() {
      dropZone.classList.remove('drag-over');
    },
    ondrop() {
      dropZone.classList.remove('drag-over');
    },
    'onlibrary-folder-drop'(event) {
      const dropped = event.detail;
      error.textContent = dropped.length ? '' : 'Drop a folder from your file manager.';
      const inputs = [...paths.querySelectorAll('input')];
      const existing = new Set(inputs.map((input) => input.value.trim()));
      const empty = inputs.filter((input) => !input.value.trim());
      for (const folder of dropped) {
        if (existing.has(folder.trim())) continue;
        const input = empty.shift();
        if (input) input.value = folder;
        else addPath(folder);
        existing.add(folder.trim());
      }
    },
  }, 'Drop folders here') : null;

  const folderField = h('div.field', h('span.s-label', 'Folders'), dropZone, paths,
    h('button.btn.small.ghost', { type: 'button', onclick: () => addPath(), style: { justifySelf: 'start' } }, icon('plus'), 'Add another folder'));
  const wholeField = h('div.s-dialog-switch', wholeRow);

  const syncKind = () => {
    const gallery = selectedType === 'photos' || selectedType === 'models';
    wholeField.hidden = !gallery;
    folderField.hidden = gallery && whole.checked;
    wholeHelp.textContent = selectedType === 'models'
      ? 'Finds 3D models and Blender files on every drive, leaving out system and program folders. Runs slowly in the background.'
      : 'Finds pictures on every drive, leaving out system and program folders and small icons. Runs slowly in the background.';
    name.placeholder = { photos: 'Photos', models: '3D models', shows: 'TV shows' }[selectedType] ?? 'Movies';
  };
  syncKind();

  const titleId = uid('library');
  const dialog = h('dialog.s-dialog', { 'aria-labelledby': titleId });
  const form = h('form.form', {
    method: 'dialog',
    async onsubmit(e) {
      e.preventDefault();
      error.textContent = '';
      const body = {
        name: name.value,
        type: selectedType,
        paths: [...paths.querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean),
        wholeComputer: (selectedType === 'photos' || selectedType === 'models') && whole.checked,
      };
      try {
        if (lib) await api(`/api/libraries/${lib.id}`, { method: 'PUT', body });
        else await api('/api/libraries', { method: 'POST', body });
        dialog.close();
        toast(lib ? 'Library saved. Scanning now.' : 'Library added. Scanning now.');
        onSaved();
      } catch (err) {
        error.textContent = err.message;
      }
    },
  },
    h('h1', { id: titleId }, lib ? `Edit ${lib.name}` : 'Add library'),
    h('label.field', 'Library name', name),
    h('fieldset.s-fieldset',
      h('legend', lib ? 'Type (can’t be changed)' : 'Type'),
      h('div.s-type-grid', typeCards),
    ),
    wholeField,
    folderField,
    error,
    h('div.dialog-actions',
      h('button.btn.ghost', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
      h('button.btn.primary', { type: 'submit' }, lib ? 'Save library' : 'Add library'),
    ),
  );
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  name.focus();
}

function browseRemoteDrive(drive) {
  const titleId = uid('remote-drive');
  const dialog = h('dialog.storage-dialog', { 'aria-labelledby': titleId });
  const where = h('div.picker-path', `${drive.peerName} (${drive.peerIp}) · ${drive.path}`);
  const status = h('p.storage-status.muted.small', { role: 'status' });
  const error = h('p.error-text', { role: 'alert', hidden: true });
  const list = h('div.picker-list');
  let parentPath = null;
  const up = h('button.btn', { type: 'button', hidden: true, onclick: () => { if (parentPath !== null) void openFolder(parentPath); } }, icon('up'), 'Up');

  async function openFolder(folder) {
    error.hidden = true;
    status.textContent = 'Opening folder over Tailscale…';
    fill(list);
    try {
      const data = await api(`/api/tailscale/peers/${encodeURIComponent(drive.peerId)}/fs?${new URLSearchParams({ path: folder, files: '1' })}`);
      status.textContent = data.skipped ? 'Some entries could not be read.' : '';
      where.textContent = `${drive.peerName} · ${data.path || drive.path}`;
      parentPath = data.parent ?? null;
      up.hidden = parentPath === null;
      const dirs = (data.dirs || []).map((d) =>
        h('button', { type: 'button', onclick: () => openFolder(d.path) }, icon('folder'), h('span.storage-entry-name', d.name)),
      );
      const files = (data.files || []).map((f) =>
        h('div.storage-file', icon('file'), h('span.storage-entry-name', f.name)),
      );
      fill(list, dirs, files, !dirs.length && !files.length ? h('p.picker-empty.muted.small', 'This folder is empty.') : null);
    } catch (err) {
      status.textContent = '';
      error.textContent = err.message || 'Could not browse remote folder.';
      error.hidden = false;
    }
  }

  dialog.append(
    h('div.picker',
      h('h1', { id: titleId }, `Synced drive on ${drive.peerName}`),
      h('div.storage-nav', up, h('button.btn', { type: 'button', onclick: () => openFolder(drive.path) }, 'Drive root')),
      where, status, error, list,
      h('div.dialog-actions', h('button.btn.primary', { type: 'button', onclick: () => dialog.close() }, 'Close')),
    ),
  );
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  void openFolder(drive.path);
}

// ---------- Storage ----------
async function drivesTab() {
  const panel = h('div.panel');
  if (!state.me?.canManage) {
    panel.append(settingCard({ id: 'set-mount-drive', title: 'Mount drive', badge: statusPill('muted', 'Watch only') },
      settingRow({
        title: 'Server management required',
        description: h('span', 'On the computer running Rubicon, open ', h('strong', 'Settings → Devices'),
          ', find this device, and choose ', h('strong', 'Let it manage'), '. Then reload Rubicon here.'),
      }).row,
    ));
    return { el: panel };
  }

  const openMount = async () => {
    const mounted = await chooseStorage({
      title: 'Mount a drive', button: 'Mount drive', libraries: state.libraries,
      onChoose: (path) => api('/api/fs/mounts', { method: 'POST', body: { path } }),
    });
    if (!mounted) return;
    try {
      toast('Drive mounted');
      await draw();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  const unmount = async (mount) => {
    const ok = await confirmDialog({
      title: 'Unmount drive?',
      text: 'This removes the saved location from Rubicon. Libraries that use this path will keep using it.',
      confirm: 'Unmount',
    });
    if (!ok) return;
    try {
      await api(`/api/fs/mounts/${mount.id}`, { method: 'DELETE' });
      toast('Drive unmounted');
      await draw();
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const syncRemote = async () => {
    try {
      await api('/api/tailscale/sync', { method: 'POST' });
      toast('Synced drives from connected Tailscale systems');
      await draw();
    } catch (err) {
      toast(err.message || 'Could not sync drives', 'error');
    }
  };

  const draw = async () => {
    const [mounts, tsDrivesResp] = await Promise.all([
      api('/api/fs/mounts'),
      api('/api/tailscale/drives?auto=1').catch(() => ({ drives: [] })),
    ]);
    const syncedDrives = tsDrivesResp?.drives ?? [];
    fill(panel,
      sectionHeader({
        title: 'Storage',
        scope: 'server',
      }),
      settingCard({
        id: 'set-mount-drive',
        title: 'Mounted drives',
        description: 'Save a drive, network share or folder on the server as a location for file browsing and library setup.',
        action: h('button.btn.primary', { type: 'button', onclick: openMount }, icon('plus'), 'Mount drive'),
      },
        mounts.length
          ? mounts.map((mount) => h('div.list-item',
              h('div.s-icon-tile', icon('drive')),
              h('div.grow.s-item-body', h('div.s-path.s-mono', mount.path)),
              h('div.s-item-actions',
                h('button.btn.small', { type: 'button', 'aria-label': `Unmount ${mount.path}`, onclick: () => unmount(mount) }, 'Unmount')),
            ))
          : emptyState('No drives mounted yet'),
      ),
      settingCard({
        id: 'set-synced-drives',
        title: 'Synced drives from connected systems',
        description: 'Drives discovered from other computers running Rubicon on your Tailscale network. PIN-locked folders are never shared.',
        action: h('div.s-item-actions',
          h('button.btn.small', { type: 'button', onclick: syncRemote }, icon('refresh'), 'Sync drives'),
          h('a.btn.small', { href: '#/settings/tailscale' }, icon('link'), 'Tailscale'),
        ),
      },
        syncedDrives.length
          ? syncedDrives.map((d) => h('div.list-item',
              h('div.s-icon-tile', icon('drive')),
              h('div.grow.s-item-body',
                h('div.s-item-title', `${d.peerName} · ${d.name}`, statusPill(d.online ? 'ok' : 'muted', d.online ? 'Online' : 'Offline')),
                h('div.s-row-desc.s-mono', `${d.peerIp}:${d.peerPort} · ${d.path}`),
              ),
              h('div.s-item-actions',
                h('button.btn.small', { type: 'button', disabled: !d.online, onclick: () => browseRemoteDrive(d) }, 'Browse'),
              ),
            ))
          : emptyState(
              'No synced drives yet',
              'Connect another computer running Rubicon to your Tailscale network and click Sync drives.',
              h('button.btn.primary', { type: 'button', onclick: syncRemote }, icon('refresh'), 'Sync drives now'),
            ),
      ),
    );
  };

  await draw();
  return { el: panel };
}

// ---------- Tailscale & Drive Sync ----------
async function tailscaleTab() {
  const panel = h('div.panel');
  let busy = false;

  async function draw(mode = 'auto') {
    const query = mode === 'refresh' ? '?refresh=1' : mode === 'auto' ? '?auto=1' : '';
    const st = await api(`/api/tailscale/status${query}`);
    const enabled = Boolean(st.enabled ?? (st.trustTailnet && st.syncDrives));

    const toggleRow = switchRow({
      id: 'set-ts-enabled',
      label: 'Sync drives over Tailscale',
      description: st.trustTailnetEnv
        ? 'Tailscale trust is enabled via RUBICON_TRUST_TAILNET=1. Drives from your other Rubicon computers sync automatically.'
        : 'One switch: automatically connect to your other computers running Rubicon on Tailscale and share their non-locked drives. PIN-locked folders stay hidden.',
      checked: enabled,
      disabled: !state.me?.local && !st.trustTailnetEnv,
      onchange: async (e) => {
        const next = e.target.checked;
        try {
          const body = st.trustTailnetEnv ? { syncDrives: next } : { enabled: next };
          const res = await api('/api/tailscale/settings', { method: 'PUT', body });
          const count = res.syncedDrives?.length ?? 0;
          toast(next
            ? (count ? `Tailscale sync on — ${count} drive${count === 1 ? '' : 's'} ready` : 'Tailscale sync turned on')
            : 'Tailscale sync turned off');
          await draw('cache');
        } catch (err) {
          toast(err.message, 'error');
          await draw('cache');
        }
      },
    });

    const doSync = async () => {
      if (busy) return;
      busy = true;
      try {
        const res = await api('/api/tailscale/sync', { method: 'POST' });
        const count = res.syncedDrives?.length ?? 0;
        toast(count ? `Synced ${count} drive${count === 1 ? '' : 's'}` : 'Refresh complete — no other Rubicon computers found yet');
        await draw('cache');
      } catch (err) {
        toast(err.message || 'Refresh failed', 'error');
      } finally {
        busy = false;
      }
    };

    const peerAddr = h('input', { type: 'text', placeholder: '100.x.y.z or hostname.ts.net', required: true });
    const peerName = h('input', { type: 'text', placeholder: 'Name (optional)' });
    const peerPort = h('input', { type: 'number', value: String(st.peerPort || 8420), min: '1', max: '65535', style: { width: '92px' } });

    const peerRows = st.peers.map((p) => {
      const driveChips = p.drives.length
        ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' } },
            p.drives.map((d) =>
              h('button.btn.small', {
                type: 'button',
                disabled: !d.online,
                onclick: () => browseRemoteDrive(d),
              }, icon('drive'), d.name),
            ),
          )
        : h('div.s-row-desc', p.online
            ? 'Open Rubicon and turn on Tailscale sync on this computer to share its drives.'
            : 'Offline on Tailscale.');

      return h('div.list-item',
        h('div.s-icon-tile', icon('laptop')),
        h('div.grow.s-item-body',
          h('div.s-item-title',
            p.name,
            statusPill(p.rubiconReachable ? 'ok' : p.online ? 'accent' : 'muted',
              p.rubiconReachable ? `${p.drives.length} drive${p.drives.length === 1 ? '' : 's'}` : p.online ? 'Online' : 'Offline'),
          ),
          h('div.s-row-desc.s-mono', `${p.ip} · ${p.os}`),
          driveChips,
        ),
        p.manual
          ? h('div.s-item-actions',
              h('button.btn.small.danger', {
                type: 'button',
                onclick: async () => {
                  await api(`/api/tailscale/peers/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
                  toast(`Removed ${p.name}`);
                  await draw('cache');
                },
              }, 'Remove'),
            )
          : null,
      );
    });

    fill(panel,
      sectionHeader({
        title: 'Tailscale',
        subtitle: 'Turn this on once per computer to browse drives across all your devices.',
        scope: 'server',
        actions: h('button.btn.small', { type: 'button', onclick: doSync }, icon('refresh'), 'Refresh'),
      }),
      settingCard({ title: 'Tailscale sync' },
        h('div.s-row',
          h('div.grow',
            h('div.s-item-title',
              st.selfName,
              statusPill(st.running ? 'ok' : st.installed ? 'warn' : 'muted', st.running ? 'Connected' : st.installed ? 'Tailscale off' : 'Not installed'),
              st.tailnetName ? statusPill('accent', st.tailnetName) : null,
            ),
            h('div.s-row-desc.s-mono',
              st.selfIps.length
                ? st.selfIps[0]
                : 'Install and sign in to Tailscale on this computer to connect automatically.',
            ),
            st.localOnly
              ? h('div.s-row-desc', { style: { color: 'var(--warn, #e5a93c)', marginTop: '4px' } },
                  'Note: this server is bound to local-only (127.0.0.1), so it can browse other computers, but others cannot reach it.')
              : null,
          ),
          st.lastSyncedAt ? h('span.muted.small', `Updated ${new Date(st.lastSyncedAt).toLocaleTimeString()}`) : null,
        ),
        toggleRow.row,
      ),
      settingCard({
        title: `Your computers (${st.peers.length})`,
        description: 'Click any drive below to browse its folders right here.',
      },
        peerRows.length
          ? peerRows
          : emptyState(
              'No other Tailscale computers found',
              'Sign in to Tailscale and open Rubicon on another computer — it will show up here automatically.',
              h('button.btn.primary', { type: 'button', onclick: doSync }, icon('refresh'), 'Refresh'),
            ),
      ),
      h('details.s-card', { style: { padding: '12px 16px' } },
        h('summary', { style: { cursor: 'pointer', fontWeight: '500' } }, 'Advanced: add a computer manually'),
        h('p.s-row-desc', { style: { margin: '8px 0 10px' } }, 'Only needed if a computer isn’t discovered automatically or uses a custom port.'),
        h('form.storage-form', {
          onsubmit: async (e) => {
            e.preventDefault();
            try {
              await api('/api/tailscale/peers', {
                method: 'POST',
                body: { address: peerAddr.value.trim(), name: peerName.value.trim() || undefined, port: Number(peerPort.value) || 8420 },
              });
              toast('Computer added and drives synced');
              await draw('cache');
            } catch (err) {
              toast(err.message || 'Could not add computer', 'error');
            }
          },
        }, peerAddr, peerName, peerPort, h('button.btn.primary', { type: 'submit' }, 'Add')),
      ),
    );
  }

  await draw('auto');
  return { el: panel };
}

// ---------- Devices ----------
async function devicesTab() {
  const panel = h('div.panel');
  const local = state.me.local;
  const pairButton = (cls) => h(`button.btn.${cls}`, { type: 'button', onclick: () => openPairDialog(draw) }, icon('qr'), 'Pair a device');

  const draw = async () => {
    const devices = await api('/api/devices');
    fill(panel,
      sectionHeader({
        title: 'Devices',
        subtitle: local
          ? 'Phones, tablets and computers that can watch on this server. They stay paired until you remove them. Let a device manage the server only if you trust whoever uses it.'
          : 'Devices that can watch on this server. Pair new ones from the computer running Rubicon.',
        actions: h('a.btn', { href: '#/settings/drives' }, icon('drive'), 'Open Storage'),
      }),
      settingCard({
        id: 'set-paired',
        title: 'Paired devices',
        action: local && devices.length ? pairButton('small') : null,
      },
        devices.length
          ? devices.map((d) => h('div.list-item',
              h('div.s-icon-tile', icon(/iPhone|iPad|Android/.test(d.name) ? 'phone' : 'laptop')),
              h('div.grow.s-item-body',
                h('div.s-item-title', d.name, d.current ? statusPill('ok', 'This device') : null,
                  d.canManage ? statusPill('accent', 'Can manage') : statusPill('muted', 'Watch only')),
                h('div.s-row-desc', `Paired ${new Date(d.pairedAt * 1000).toLocaleDateString()} · Last used ${ago(d.lastSeen)}`),
              ),
              h('div.s-item-actions',
                local && h('button.btn.small', { type: 'button', 'data-manage': d.id, 'aria-label': d.canManage ? `Let ${d.name} only watch` : `Let ${d.name} manage the server`, onclick: () => setCanManage(d) }, d.canManage ? 'Only watch' : 'Let it manage'),
                (d.current || state.me.canManage) && h('button.btn.small.danger', { type: 'button', onclick: () => remove(d) }, d.current ? 'Unpair this device' : 'Remove')),
            ))
          : emptyState(
              'No paired devices yet',
              local
                ? 'Pair a phone, tablet or another computer with a QR code or link.'
                : 'New devices are paired from the computer running Rubicon.',
              local ? pairButton('primary') : null,
            ),
      ),
      thisDevice(),
    );
  };

  // Kept in this browser, not on the server: each device chooses for itself.
  const thisDevice = () => {
    const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;
    const savedSplash = store.get('splash', null);
    const splashOn = savedSplash !== null ? Boolean(savedSplash) : !(touch && store.get('mobileSplashSeen', false));

    const autoplay = switchRow({
      id: 'set-autoplay',
      label: 'Autoplay next video',
      description: 'Play the next episode or video when the current one finishes.',
      checked: store.get('autoplay', true),
      onchange: (e) => store.set('autoplay', e.target.checked),
    });
    const splash = switchRow({
      id: 'set-splash',
      label: 'Privacy screen',
      description: 'Show nothing from your library until you choose to go in, even in a tab the browser reopens on its own.',
      checked: splashOn,
      onchange(e) {
        store.set('splash', e.target.checked);
        if (touch) store.set('mobileSplashSeen', !e.target.checked);
      },
    });
    return settingCard({ title: 'This device', description: 'Saved in this browser only.' },
      autoplay.row, splash.row, touch ? h('div.s-row', homeShortcutHelp()) : null);
  };

  const setCanManage = async (d) => {
    const canManage = !d.canManage;
    if (canManage && !(await confirmDialog({
      title: `Let ${d.name} manage the server?`,
      text: 'It will be able to mount drives, browse this computer’s folders, add and remove libraries with their watch history, change settings and remove other devices.',
      confirm: 'Let it manage',
    }))) return;
    try {
      await api(`/api/devices/${d.id}`, { method: 'PUT', body: { canManage } });
      toast(canManage ? `${d.name} can manage the server` : `${d.name} can only watch`);
      await draw();
      panel.querySelector(`[data-manage="${d.id}"]`)?.focus({ preventScroll: true });
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const remove = async (d) => {
    const ok = await confirmDialog(d.current
      ? { title: 'Unpair this device?', text: 'To watch here again, you’ll need to scan a new code on the computer running the server.', confirm: 'Unpair', danger: true }
      : { title: `Remove ${d.name}?`, text: 'It will need to be paired again before it can watch.', confirm: 'Remove device', danger: true });
    if (!ok) return;
    try {
      if (d.current) {
        await api('/api/devices/forget', { method: 'POST' });
        window.dispatchEvent(new CustomEvent('rubicon:signed-out'));
        return;
      }
      await api(`/api/devices/${d.id}`, { method: 'DELETE' });
      toast(`Removed ${d.name}`);
      draw();
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  await draw();
  return { el: panel };
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(sec) {
  const s = Math.max(0, Date.now() / 1000 - sec);
  if (s < 60) return 'just now';
  if (s < 3600) return relative.format(-Math.round(s / 60), 'minute');
  if (s < 86400) return relative.format(-Math.round(s / 3600), 'hour');
  return relative.format(-Math.round(s / 86400), 'day');
}

// ---------- Software updates ----------
function softwareUpdates(initial, installedCommit) {
  const working = new Set(['checking', 'waiting', 'installing', 'restarting']);
  let status = initial;
  let timer;
  let request;
  let closed = false;

  const pill = h('span');
  const version = h('span.s-mono');
  const details = h('span', { role: 'status' });
  const checked = h('span');
  const error = h('p.error-text', { role: 'alert', hidden: true });
  const refresh = h('button.btn.small.primary', { type: 'button', hidden: true, onclick: () => location.reload() }, icon('refresh'), 'Reload Rubicon');
  const check = h('button.btn.small', { type: 'button', hidden: !status.available, onclick: () => change('POST', '/api/updates/check') }, 'Check and install updates');

  const auto = switchRow({
    label: 'Install updates automatically',
    description: 'Check for new versions and install them when no one is watching.',
    checked: status.automatic,
    disabled: !status.available,
    onchange: () => change('PUT', '/api/updates', { automatic: auto.input.checked }),
  });

  function draw() {
    const updated = !!status.commit && status.commit !== initial.commit;
    const commit = status.commit ?? installedCommit;
    const target = status.target?.slice(0, 7);
    const messages = {
      ready: status.automatic ? 'Rubicon will check for updates automatically.' : 'Automatic updates are off.',
      checking: 'Checking for updates…',
      current: 'Rubicon is up to date.',
      waiting: target ? `Update ${target} is waiting for the server to be idle.` : 'Waiting for the server to be idle.',
      installing: 'Installing the update…',
      restarting: 'Restarting Rubicon…',
      blocked: 'Updates need a clean Git checkout tracking the official Main branch.',
      failed: 'The update could not be checked or installed. Try again.',
    };
    const [kind, text] = updated ? ['ok', 'Updated']
      : !status.available ? ['muted', 'Unavailable']
        : working.has(status.phase) ? ['accent', 'Updating']
          : { current: ['ok', 'Up to date'], failed: ['bad', 'Failed'], blocked: ['warn', 'Blocked'] }[status.phase] ?? [];
    fill(pill, kind ? statusPill(kind, text) : null);
    version.textContent = commit ? commit.slice(0, 7) : '';
    details.textContent = updated
      ? `Rubicon updated to ${status.commit.slice(0, 7)}. Reload to use the latest interface.`
      : status.available ? messages[status.phase] : 'Updates are unavailable for this server launch.';
    checked.textContent = status.checkedAt && !updated ? ` Last checked ${new Date(status.checkedAt).toLocaleString()}.` : '';
    auto.input.checked = status.automatic;
    auto.input.disabled = !status.available;
    check.disabled = !status.available || working.has(status.phase);
    refresh.hidden = !updated;
  }

  let changing = false;
  const shouldPoll = () => !closed && status.available && (status.automatic || working.has(status.phase));

  function schedule() {
    clearTimeout(timer);
    if (shouldPoll() && !document.hidden) {
      timer = setTimeout(poll, 2000);
    }
  }

  async function poll() {
    clearTimeout(timer);
    if (closed || document.hidden) return;
    request?.abort();
    request = new AbortController();
    const signal = request.signal;
    try {
      const data = await api('/api/updates', { signal });
      if (!signal.aborted) {
        status = data;
        draw();
      }
    } catch {
      if (!signal.aborted && working.has(status.phase)) details.textContent = 'Waiting for Rubicon to reconnect…';
    } finally {
      if (!signal.aborted) schedule();
    }
  }

  const onVisibility = () => {
    if (closed) return;
    if (document.hidden) clearTimeout(timer);
    else if (shouldPoll() && !changing) poll();
  };
  document.addEventListener('visibilitychange', onVisibility);

  async function change(method, url, body) {
    clearTimeout(timer);
    request?.abort();
    request = new AbortController();
    const signal = request.signal;
    changing = true;
    auto.input.disabled = check.disabled = true;
    error.hidden = true;
    try {
      const data = await api(url, { method, body, signal });
      if (!signal.aborted) status = data;
    } catch (err) {
      if (!signal.aborted) {
        error.textContent = err.message;
        error.hidden = false;
      }
    } finally {
      if (!signal.aborted) {
        changing = false;
        draw();
        schedule();
      }
    }
  }

  draw();
  schedule();

  return {
    el: settingCard({ id: 'set-updates', title: 'Software updates' },
      settingRow({
        title: 'Version',
        badge: [version, pill],
        description: [details, checked],
        status: error,
        control: [check, refresh],
      }).row,
      auto.row,
    ),
    cleanup() {
      closed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      request?.abort();
    },
  };
}

// ---------- Subtitle appearance ----------
const DEFAULT_TEXT_STYLE = { size: 100, background: 72, lift: 0 };

function subtitleAppearance() {
  const settings = { ...DEFAULT_TEXT_STYLE, ...store.get('textStyle', {}) };
  const sample = h('span.s-sub-sample', 'I think this is the beginning\nof a beautiful friendship.');
  const stage = h('div.s-sub-preview', { 'aria-hidden': 'true' }, h('div.s-sub-preview-track', sample));

  const syncPreview = () => {
    sample.style.fontSize = `${Math.round(16 * (settings.size / 100))}px`;
    sample.style.background = `rgb(0 0 0 / ${settings.background}%)`;
    stage.style.setProperty('--sub-lift', `${settings.lift}%`);
  };
  syncPreview();

  const slider = (title, description, key, min, max, step) => {
    const out = h('output.s-range-val', `${settings[key]}%`);
    const set = (value) => {
      settings[key] = value;
      out.textContent = `${value}%`;
      store.set('textStyle', settings);
      syncPreview();
      sync();
    };
    const input = h('input.s-range', {
      type: 'range', min, max, step, value: String(settings[key]), 'aria-label': title,
      oninput: () => set(input.valueAsNumber),
    });
    const { row, sync } = settingRow({
      title, description,
      control: [input, out],
      reset: {
        isDefault: () => settings[key] === DEFAULT_TEXT_STYLE[key],
        run() { input.value = String(DEFAULT_TEXT_STYLE[key]); set(DEFAULT_TEXT_STYLE[key]); },
      },
    });
    return row;
  };

  return settingCard({ id: 'set-subtitles', title: 'Subtitle appearance', scope: 'device' },
    stage,
    slider('Size', 'Text size in the player.', 'size', 75, 175, 5),
    slider('Background opacity', 'How dark the box behind the text is.', 'background', 0, 100, 1),
    slider('Raise by', 'Lift subtitles clear of the bottom edge.', 'lift', 0, 40, 1),
  );
}

// ---------- Automatic captions ----------
/** `fields` are the program and model path rows; `reload` reads settings again once setup has filled them in. */
function captionSetup(initial, config, fields, reload) {
  let status = initial ?? {
    phase: 'idle',
    enabled: Boolean(config.autoCaptions && config.captionModelPath),
    message: null,
  };
  let timer;
  let pollSeq = 0;
  const request = new AbortController();
  const { signal } = request;
  const detail = h('span', { role: 'status' });
  const pill = h('span');
  const toggleBtn = h('button.btn.small', { type: 'button', onclick: toggle });
  const progress = h('progress', { hidden: true, 'aria-label': 'Installing captions' });

  function draw(next) {
    clearTimeout(timer);
    pollSeq++;
    const wasInstalling = status.phase === 'installing';
    status = next;
    const installing = status.phase === 'installing';
    const failed = status.phase === 'failed';
    toggleBtn.disabled = installing;
    for (const field of fields) field.input.disabled = installing;
    toggleBtn.classList.toggle('primary', !status.enabled);
    toggleBtn.textContent = installing ? 'Installing…'
      : status.enabled ? 'Turn off automatic captions'
        : failed ? 'Retry automatic captions' : 'Enable automatic captions';
    progress.hidden = !installing;
    const [kind, text] = installing ? ['accent', 'Installing']
      : status.enabled ? ['ok', 'On']
        : failed ? ['bad', 'Failed']
          : status.phase === 'ready' ? ['muted', 'Off'] : ['muted', 'Not installed'];
    fill(pill, statusPill(kind, text));
    detail.textContent = status.message ?? (status.enabled
      ? 'Movies without English captions get them in the background.'
      : status.phase === 'ready'
        ? 'Installed and currently off.'
        : 'Installs whisper.cpp and its multilingual model on the server, then starts making captions.');
    if (installing) {
      if (!document.hidden && !signal.aborted) timer = setTimeout(poll, 1000);
    } else if (wasInstalling) reload();
  }

  async function poll() {
    clearTimeout(timer);
    if (signal.aborted || document.hidden) return;
    const seq = ++pollSeq;
    try {
      const next = await api('/api/captions/setup', { signal });
      if (!signal.aborted && seq === pollSeq) draw(next);
    } catch {
      if (signal.aborted || seq !== pollSeq) return;
      detail.textContent = 'Waiting for Rubicon to reconnect…';
      if (!document.hidden) timer = setTimeout(poll, 2000);
    }
  }

  const onVisibility = () => {
    if (signal.aborted) return;
    if (document.hidden) clearTimeout(timer);
    else if (status.phase === 'installing') poll();
  };
  document.addEventListener('visibilitychange', onVisibility, { signal });

  async function toggle() {
    toggleBtn.disabled = true;
    try {
      if (status.enabled) await api('/api/settings', { method: 'PUT', body: { autoCaptions: false }, signal });
      else await api('/api/captions/setup', { method: 'POST', signal });
      const next = await api('/api/captions/setup', { signal });
      if (!signal.aborted) draw(next);
    } catch (err) {
      if (signal.aborted) return;
      toggleBtn.disabled = false;
      detail.textContent = err.message;
    }
  }

  draw(status);

  return {
    el: settingCard({ id: 'set-captions', title: 'Automatic captions', scope: 'server' },
      settingRow({
        title: 'Movie captions',
        badge: pill,
        description: 'Make English captions from the dialogue, on the server computer.',
        status: [detail, progress],
        control: toggleBtn,
      }).row,
      fields.length ? fields.map((f) => f.row) : localNote('The whisper.cpp program and model can only be changed on the computer running Rubicon.'),
    ),
    cleanup() {
      clearTimeout(timer);
      request.abort();
    },
  };
}

// ---------- Playback, subtitles, translation and server ----------
const HW_LABELS = {
  none: 'Processor (works everywhere)',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel Quick Sync',
  vaapi: 'VAAPI (Linux, Intel or AMD)',
  amf: 'AMD AMF (Windows)',
  videotoolbox: 'Apple VideoToolbox (macOS)',
};

const SCAN_PRESETS = [
  [0, 'Never'],
  [15, 'Every 15 minutes'],
  [60, 'Every hour'],
  [360, 'Every 6 hours'],
  [1440, 'Every day'],
];

const IDLE_WAIT_PRESETS = [
  [1, '1 minute'],
  [5, '5 minutes'],
  [10, '10 minutes'],
  [15, '15 minutes'],
  [30, '30 minutes'],
  [60, '1 hour'],
];

/** What a new server starts with (DEFAULTS in src/config.ts). A setting away from this can be reset. */
const SERVER_DEFAULTS = {
  hwAccel: 'nvenc',
  vaapiDevice: '/dev/dri/renderD128',
  maxTranscodes: 4,
  upscale: false,
  upscalePreset: 'balanced',
  upscaleTarget: 1080,
  translateTitles: false,
  ollamaUrl: 'http://127.0.0.1:18434/v1',
  translateModel: 'gemma-4-E4B-it-Q4_K_M',
  scanIntervalMinutes: 60,
  scanOnlyWhenIdle: true,
  scanIdleMinutes: 5,
  organizeShows: false,
  ffmpegPath: '',
  ffprobePath: '',
  blenderPath: '',
};

function localNote(text) {
  return h('p.s-local-note', icon('info'), text);
}

/**
 * Server settings as rows that save when changed. `settings` holds the latest answer of GET /api/settings; after
 * each save, successful or not, the rows for the changed keys show what the server has.
 */
function serverSettings(initial) {
  const rows = new Map();
  const saving = new Map();
  const listeners = [];
  let queue = Promise.resolve();
  const defaultFor = (key) => (key === 'hwAccel' && self.settings.platform === 'darwin' ? 'videotoolbox' : SERVER_DEFAULTS[key]);
  const self = {
    settings: initial,
    /** `fn` runs whenever the settings were read again. */
    onRead: (fn) => listeners.push(fn),
    show(key, fn) { rows.set(key, fn); },
    async reload() {
      self.settings = await api('/api/settings');
      for (const [key, fn] of rows) if (!saving.get(key)) fn(self.settings.config[key]);
      listeners.forEach((fn) => fn());
    },
    save(key, value) {
      saving.set(key, (saving.get(key) ?? 0) + 1);
      queue = queue.then(async () => {
        try {
          await api('/api/settings', { method: 'PUT', body: { [key]: value } });
        } catch (err) {
          toast(err.message, 'error');
        }
        saving.set(key, saving.get(key) - 1);
        // Also after an error, so the control goes back to what the server has.
        await self.reload().catch(() => { if (!saving.get(key)) rows.get(key)?.(self.settings.config[key]); });
      });
      return queue;
    },
    reset: (key, disabled = false) => ({
      isDefault: () => disabled || self.settings.config[key] === defaultFor(key),
      run: () => self.save(key, defaultFor(key)),
    }),
    /** An on/off setting. `confirmOn` is asked before turning it on. */
    toggle(key, { disabled, confirmOn, ...row }) {
      const s = switchRow({
        ...row, disabled, checked: initial.config[key], reset: self.reset(key, disabled),
        async onchange() {
          const on = s.input.checked;
          if (on && confirmOn && !(await confirmDialog(confirmOn))) {
            s.input.checked = false;
            s.sync();
            return;
          }
          self.save(key, on);
        },
      });
      self.show(key, (v) => { s.input.checked = v; s.sync(); });
      return s;
    },
    /** A typed setting. `extra` goes beside the field. */
    text(key, { title, description, id, canReset = true, extra, below, ...attrs }) {
      const field = draftInput({ type: 'text', 'aria-label': title, ...attrs, value: initial.config[key], commit: (v) => self.save(key, v) });
      const { row, sync } = settingRow({
        title, description, id, below, control: [field.input, extra],
        reset: canReset ? self.reset(key, attrs.disabled) : undefined,
      });
      row.classList.add('s-row-text');
      self.show(key, (v) => { field.set(v); sync(); });
      return { row, input: field.input, set: field.set };
    },
  };
  return self;
}

async function serverTab(tab) {
  if (tab === 'captions' && !state.me?.canManage) return captionsTab(null);
  const server = serverSettings(await api('/api/settings'));
  return { playback: playbackTab, captions: captionsTab, language: languageTab, server: systemTab }[tab](server);
}

function playbackTab(server) {
  const { hwAccelOptions, config, upscale } = server.settings;
  const name = (id) => HW_LABELS[id] ?? id;

  const encoder = selectControl({
    label: 'Hardware conversion',
    options: hwAccelOptions.map((id) => [id, name(id)]),
    value: config.hwAccel,
    onchange(id) {
      fill(encoderStatus, 'Testing this encoder…');
      server.save('hwAccel', id);
    },
  });
  const encoderStatus = h('span', { role: 'status' });
  const encoderRow = settingRow({
    id: 'set-encoder',
    title: 'Hardware conversion',
    description: 'What converts videos a browser can’t play directly. Graphics hardware keeps the processor free.',
    status: encoderStatus,
    control: encoder.el,
    reset: server.reset('hwAccel'),
  });
  const vaapi = server.text('vaapiDevice', {
    title: 'VAAPI device',
    description: 'The graphics device to convert with.',
    placeholder: SERVER_DEFAULTS.vaapiDevice,
  });
  const drawEncoder = () => {
    const { hwAccelActive: active, config: { hwAccel: chosen } } = server.settings;
    fill(encoderStatus, active === chosen
      ? `Converting with ${name(active)}.`
      : [statusPill('warn', 'Not available'), ` Converting with ${name(active)} instead.`]);
    vaapi.row.hidden = chosen !== 'vaapi';
  };
  server.show('hwAccel', (id) => { encoder.select.value = id; encoderRow.sync(); });
  server.onRead(drawEncoder);
  drawEncoder();

  const count = stepper({ min: 1, max: 64, value: config.maxTranscodes, label: 'streams converting at once', onchange: (n) => server.save('maxTranscodes', n) });
  const inUse = h('span');
  const countRow = settingRow({
    id: 'set-transcodes',
    title: 'Streams converting at once',
    description: 'A lower limit keeps the server responsive.',
    status: inUse,
    control: count.el,
    reset: server.reset('maxTranscodes'),
  });
  server.show('maxTranscodes', (n) => { count.set(n); countRow.sync(); });
  const drawInUse = () => { inUse.textContent = `${server.settings.activeTranscodes || 'None'} converting now.`; };
  server.onRead(drawInUse);
  drawInUse();

  const upscaling = server.toggle('upscale', {
    id: 'set-upscale',
    label: 'Upscale low-resolution video',
    description: 'Sharpen videos below the target resolution with the graphics card while they play.',
    status: upscale.available ? null : `Unavailable on this computer (${upscale.reason ?? 'no supported graphics card'}).`,
    disabled: !upscale.available,
  });

  const UPSCALE_PRESET_OPTIONS = [
    ['balanced', 'Balanced (deband + sharp)'],
    ['sharp', 'Sharp (detail reconstruction)'],
    ['cinematic', 'Cinematic (CAS sharpen)'],
    ['anime', 'Animation (line restore)'],
  ];
  const UPSCALE_TARGET_OPTIONS = [
    ['1080', '1080p'],
    ['1440', '1440p'],
    ['2160', '4K (2160p)'],
  ];
  const upscalePreset = selectControl({
    label: 'Upscale preset',
    options: UPSCALE_PRESET_OPTIONS,
    value: config.upscalePreset ?? SERVER_DEFAULTS.upscalePreset,
    disabled: !upscale.available,
    onchange: (v) => server.save('upscalePreset', v),
  });
  const upscalePresetRow = settingRow({
    id: 'set-upscale-preset',
    title: 'Upscale preset',
    description: 'Quality profile used by the server GPU upscaler.',
    status: upscale.available
      ? (upscale.shaders ? 'GLSL shader hooks available.' : 'Using built-in libplacebo filters (GLSL shader hooks unavailable).')
      : null,
    control: upscalePreset.el,
    reset: server.reset('upscalePreset', !upscale.available),
  });
  server.show('upscalePreset', (v) => { upscalePreset.select.value = v; upscalePresetRow.sync(); });

  const upscaleTarget = selectControl({
    label: 'Upscale target',
    options: UPSCALE_TARGET_OPTIONS,
    value: String(config.upscaleTarget ?? SERVER_DEFAULTS.upscaleTarget),
    disabled: !upscale.available,
    onchange: (v) => server.save('upscaleTarget', Number(v)),
  });
  const upscaleTargetRow = settingRow({
    id: 'set-upscale-target',
    title: 'Upscale target',
    description: 'Maximum output height when upscaling low-resolution video.',
    control: upscaleTarget.el,
    reset: server.reset('upscaleTarget', !upscale.available),
  });
  server.show('upscaleTarget', (v) => { upscaleTarget.select.value = String(v); upscaleTargetRow.sync(); });

  return {
    el: h('div.panel',
      sectionHeader({ title: 'Playback', subtitle: 'How the server converts video for each device.', scope: 'server' }),
      settingCard({ title: 'Conversion' }, encoderRow.row, vaapi.row, countRow.row),
      settingCard({ title: 'Picture' }, upscaling.row, upscalePresetRow.row, upscaleTargetRow.row),
    ),
    // Leaving the page must not drop a press the stepper is still waiting to report.
    cleanup: () => count.flush(),
  };
}

async function captionsTab(server) {
  const header = sectionHeader({ title: 'Subtitles', subtitle: server ? 'How subtitles look, and captions for movies that have none.' : 'How subtitles look.' });
  if (!server) return { el: h('div.panel', header, subtitleAppearance()) };
  const { canChangePrograms: local, config } = server.settings;
  const status = await api('/api/captions/setup').catch(() => null);
  const fields = local ? [
    server.text('whisperPath', {
      title: 'Whisper program', description: 'Use your own whisper.cpp build.', placeholder: 'whisper-cli', canReset: false,
    }),
    server.text('captionModelPath', {
      title: 'Whisper model', description: 'Path to a GGML model file.', placeholder: 'Path to ggml-base.bin', canReset: false,
    }),
  ] : [];
  const captions = captionSetup(status, config, fields, () => server.reload().catch(() => {}));
  return {
    el: h('div.panel',
      header,
      subtitleAppearance(),
      captions.el,
    ),
    cleanup: captions.cleanup,
  };
}

function languageTab(server) {
  const { canChangePrograms: local } = server.settings;
  const english = server.toggle('translateTitles', {
    id: 'set-english',
    label: 'Show titles in English',
    description: 'Translate titles in Japanese, Chinese, Korean, Cyrillic and other scripts. This happens on the server computer, and nothing is sent elsewhere.',
  });

  const modelListId = uid('local-models');
  const modelList = h('datalist', { id: modelListId });
  const found = h('div.s-row-status', { role: 'status' });
  const choices = h('div.s-models');
  const detectBtn = h('button.btn.small', { type: 'button', onclick: () => detect(true) }, 'Detect models');
  const endpoint = server.text('ollamaUrl', {
    title: 'Endpoint',
    description: 'Local model server (llama.cpp / Hermes Agent runtime), or another OpenAI-compatible server on this computer.',
    type: 'url',
    placeholder: SERVER_DEFAULTS.ollamaUrl,
    disabled: !local,
  });
  const model = server.text('translateModel', {
    title: 'Model',
    description: 'The local GGUF model that translates titles.',
    placeholder: SERVER_DEFAULTS.translateModel,
    list: modelListId,
    disabled: !local,
    extra: [modelList, local ? detectBtn : null],
    below: [found, choices],
  });

  let models = [];
  const draw = () => {
    const chosen = server.settings.config.translateModel;
    fill(modelList, models.map((m) => h('option', { value: m })));
    fill(choices, models.slice(0, 12).map((m) => h('button.s-model', {
      type: 'button', disabled: !local, 'aria-pressed': String(m === chosen), onclick: () => server.save('translateModel', m),
    }, m)));
  };
  async function detect(asked) {
    detectBtn.disabled = true;
    try {
      ({ models } = await api('/api/translate/models'));
      found.textContent = models.length
        ? `Found ${models.length} model${models.length === 1 ? '' : 's'} on this computer.`
        : asked ? 'No models found. Check that your local model server (llama.cpp / Hermes Agent runtime) is running.' : '';
    } catch (err) {
      if (asked) found.textContent = err.message;
    } finally {
      detectBtn.disabled = false;
    }
    draw();
  }
  let url = server.settings.config.ollamaUrl;
  server.onRead(() => {
    draw();
    if (server.settings.config.ollamaUrl === url) return;
    url = server.settings.config.ollamaUrl;
    detect(true);
  });
  draw();
  void detect(false);

  return {
    el: h('div.panel',
      sectionHeader({ title: 'Translation', subtitle: 'English titles for your library, made by a local model on your own computer.', scope: 'server' }),
      settingCard({ title: 'Titles' }, english.row),
      settingCard({ id: 'set-model', title: 'Local model server (llama.cpp / Hermes Agent runtime)' },
        local ? null : localNote('The endpoint and model can only be changed on the computer running Rubicon.'),
        endpoint.row,
        model.row,
        settingRow({
          title: 'Runtime',
          description: 'Uses your local llama.cpp / Hermes Agent runtime by default, or any localhost OpenAI-compatible server.',
          control: copyChip(SERVER_DEFAULTS.ollamaUrl, 'Copy default local model server URL'),
        }).row,
      ),
    ),
  };
}

async function systemTab(server) {
  const { canChangePrograms: local, commit, config, ffmpegResolved } = server.settings;
  const updates = softwareUpdates(await api('/api/updates'), commit);

  // A custom number of minutes shows its own field beside the list of usual ones.
  const isPreset = (n) => SCAN_PRESETS.some(([minutes]) => minutes === n);
  let custom = !isPreset(config.scanIntervalMinutes);
  const every = selectControl({
    label: 'Rescan libraries',
    options: [...SCAN_PRESETS, ['custom', 'Custom']],
    value: custom ? 'custom' : config.scanIntervalMinutes,
    onchange(value) {
      custom = value === 'custom';
      minutesField.hidden = !custom;
      if (custom) minutes.input.focus();
      else server.save('scanIntervalMinutes', Number(value));
    },
  });
  const minutes = draftInput({
    type: 'number', min: 0, max: 7 * 24 * 60, required: true, 'aria-label': 'Minutes between scans',
    value: config.scanIntervalMinutes, commit: (v) => server.save('scanIntervalMinutes', Number(v)),
  });
  const minutesField = h('span.s-unit', { hidden: !custom }, minutes.input, 'minutes');
  const resetScan = server.reset('scanIntervalMinutes');
  const scanRow = settingRow({
    id: 'set-scan',
    title: 'Rescan libraries',
    description: 'How often to look for new and removed files. Scan in Libraries always works.',
    control: [minutesField, every.el],
    reset: { ...resetScan, run() { custom = false; resetScan.run(); } },
  });
  server.show('scanIntervalMinutes', (n) => {
    custom ||= !isPreset(n);
    every.select.value = custom ? 'custom' : String(n);
    minutesField.hidden = !custom;
    minutes.set(n);
    scanRow.sync();
  });

  const idleOnly = server.toggle('scanOnlyWhenIdle', {
    id: 'set-scan-idle',
    label: 'Scan only when PC is idle',
    description: 'Wait until this computer is idle (no input, low CPU, and no active playback or 3D tools) before running automatic scans. Manual scans still run right away.',
  });

  const idleWaitOptions = IDLE_WAIT_PRESETS.some(([m]) => m === config.scanIdleMinutes)
    ? IDLE_WAIT_PRESETS
    : [...IDLE_WAIT_PRESETS, [config.scanIdleMinutes, `${config.scanIdleMinutes} minutes`]].sort((a, b) => a[0] - b[0]);
  const idleWait = selectControl({
    label: 'Wait for PC idle',
    options: idleWaitOptions,
    value: config.scanIdleMinutes,
    disabled: !config.scanOnlyWhenIdle,
    onchange: (v) => server.save('scanIdleMinutes', Number(v)),
  });
  const idleWaitRow = settingRow({
    id: 'set-scan-idle-minutes',
    title: 'Wait for PC idle',
    description: 'How long this computer should be idle before an automatic scan starts.',
    control: idleWait.el,
    reset: server.reset('scanIdleMinutes'),
  });
  server.show('scanIdleMinutes', (n) => {
    if (![...idleWait.select.options].some((o) => Number(o.value) === n)) {
      idleWait.select.append(h('option', { value: n }, `${n} minutes`));
    }
    idleWait.select.value = String(n);
    idleWaitRow.sync();
  });
  server.onRead(() => {
    idleWait.select.disabled = !server.settings.config.scanOnlyWhenIdle;
  });

  const organize = server.toggle('organizeShows', {
    id: 'set-organize',
    label: 'Organize show folders',
    description: 'Move loose episodes and their subtitles into a folder per show during scans.',
    confirmOn: {
      title: 'Organize show folders?',
      text: 'Rubicon scans your libraries now and moves loose episodes on disk into show folders. Turning this off later does not move them back.',
      confirm: 'Organize folders',
    },
  });

  const program = (key, title, description, placeholder) =>
    server.text(key, { title, description, placeholder, disabled: !local }).row;

  let system = systemCard(server.settings);
  server.onRead(() => {
    const next = systemCard(server.settings);
    system.replaceWith(next);
    system = next;
  });

  return {
    el: h('div.panel',
      sectionHeader({ title: 'Server', subtitle: 'Updates, scanning and the programs Rubicon runs.', scope: 'server' }),
      updates.el,
      settingCard({ title: 'Scanning' }, scanRow.row, idleOnly.row, idleWaitRow.row, organize.row),
      settingCard({ id: 'set-programs', title: 'Program paths' },
        local ? null : localNote('Program paths can only be changed on the computer running Rubicon.'),
        program('ffmpegPath', 'ffmpeg', 'Leave empty to use Rubicon’s own copy, or the one on PATH.', ffmpegResolved.ffmpeg),
        program('ffprobePath', 'ffprobe', 'Leave empty to use Rubicon’s own copy, or the one on PATH.', ffmpegResolved.ffprobe),
        program('blenderPath', 'Blender', 'Opens .blend files in the 3D viewer, if installed.', 'blender'),
      ),
      system,
    ),
    cleanup: updates.cleanup,
  };
}

/** What the server is running on, and whether its programs were found. */
function systemCard(s) {
  const row = (title, description, control) => settingRow({ title, description, control }).row;
  const program = (id) => s.versions[id]
    ? row(id, s.versions[id], statusPill('ok', 'Found'))
    : row(id, `Not found at “${s.ffmpegResolved[id]}”.`, statusPill('bad', 'Missing'));
  return settingCard({ id: 'set-system', title: 'System' },
    program('ffmpeg'),
    program('ffprobe'),
    row('Address', `Change it in ${s.configFile}, then restart.`, h('span.s-value.s-mono', `${s.config.host}:${s.config.port}`)),
    row('Data folder', 'Settings, watch history and thumbnails.', copyChip(s.dataDir, 'Copy data folder path')),
    row('Platform', null, h('span.s-value', `${s.platform} · Node ${s.node}`)),
  );
}
