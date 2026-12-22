import { api, confirmDialog, fill, h, icon, libraryCount, libraryIcon, store, toast, uid } from './lib.js';
import { emptyState, go, refreshLibraries, state } from './app.js';
import { homeShortcutHelp, openPairDialog } from './pair.js';
import { appearanceTab } from './preferences.js';
import { chooseStorage } from './storage.js';
import { lockedFoldersTab, lockLibrary, lockState, onLockChange } from './lock.js';
import { copyChip, saveBar, scopeBadge, sectionHeader, settingCard, statusPill, stepper, switchRow } from './settings-ui.js';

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
      { id: 'drives', label: 'Storage & drives', icon: 'drive' },
    ],
  },
  {
    label: 'Playback & AI',
    items: [
      { id: 'playback', label: 'Playback & quality', icon: 'quality' },
      { id: 'captions', label: 'Subtitles & captions', icon: 'cc' },
      { id: 'language', label: 'Language & translation', icon: 'translate' },
    ],
  },
  {
    label: 'System',
    items: [
      { id: 'server', label: 'Server & updates', icon: 'server' },
    ],
  },
];

const TABS = NAV_GROUPS.flatMap((g) => g.items);

/** Client-side index so users can jump straight to any setting from the Settings search bar. */
const SEARCH_INDEX = [
  { tab: 'devices', title: 'Paired devices', desc: 'Pair a phone, tablet or browser via QR code or link, or remove paired devices', keywords: 'pair qr code phone tablet browser unpair remove' },
  { tab: 'devices', title: 'Autoplay next video', desc: 'Automatically play the next episode or video on this device', keywords: 'next episode continuous playback' },
  { tab: 'devices', title: 'Privacy screen on open', desc: 'Hide your library behind the welcome screen until you choose to enter', keywords: 'splash hide cover screen' },
  { tab: 'appearance', title: 'Theme', desc: 'Switch between Dark, OLED black and Light themes', keywords: 'dark light oled black color mode' },
  { tab: 'appearance', title: 'Accent color', desc: 'Choose Amber, Sky, Mint or Rose highlights', keywords: 'amber sky mint rose highlight' },
  { tab: 'appearance', title: 'Library layout density', desc: 'Comfortable, Compact or Large posters grid', keywords: 'poster size grid compact comfortable large' },
  { tab: 'appearance', title: 'Badges, previews & reduced motion', desc: 'Resolution/HDR badges, animated previews and reduced motion', keywords: 'hdr 4k resolution subtitle animation motion accessibility' },
  { tab: 'locks', title: 'Locked folders & PINs', desc: 'Hide folders behind a 6-digit PIN, unlock or lock now, or reset a forgotten PIN', keywords: 'pin hide private password forgot reset' },
  { tab: 'libraries', title: 'Media libraries', desc: 'Add, edit, scan or remove Movies, TV shows, Photos and 3D models libraries', keywords: 'movies shows tv photos 3d models blender scan add folder' },
  { tab: 'drives', title: 'Mounted drives & folders', desc: 'Mount server drives or network locations for browsing and libraries', keywords: 'storage disk mount unmount nas folder path' },
  { tab: 'playback', title: 'Hardware conversion (GPU)', desc: 'Choose Processor, NVIDIA NVENC, Intel Quick Sync, VAAPI, AMD AMF or VideoToolbox', keywords: 'transcode transcoding gpu nvenc nvidia intel qsv vaapi amd amf videotoolbox cpu encoder' },
  { tab: 'playback', title: 'Concurrent transcodes', desc: 'Limit how many streams convert at the same time', keywords: 'max transcodes streams limit simultaneous' },
  { tab: 'playback', title: 'Video upscaling', desc: 'Upscale videos below 1080p during playback', keywords: 'upscale 1080p super resolution gpu quality' },
  { tab: 'captions', title: 'Automatic movie captions', desc: 'One-click whisper.cpp setup to generate English captions locally', keywords: 'whisper auto captions speech text model ggml' },
  { tab: 'captions', title: 'Subtitle appearance', desc: 'Customize subtitle size, background opacity and vertical position with live preview', keywords: 'cc font size opacity background lift position style' },
  { tab: 'language', title: 'English title translation', desc: 'Translate titles in other scripts locally with Ollama or OpenAI-compatible server', keywords: 'translate ollama local llm model japanese chinese korean cyrillic' },
  { tab: 'server', title: 'System health & status', desc: 'Inspect ffmpeg, ffprobe, active encoder, platform, address and data folder', keywords: 'ffmpeg ffprobe status health node data folder port address' },
  { tab: 'server', title: 'Software updates', desc: 'Check version, enable automatic updates or install updates now', keywords: 'update version git commit automatic reload' },
  { tab: 'server', title: 'Automatic library rescans', desc: 'Schedule how often Rubicon rescans folders for new media', keywords: 'scan interval minutes schedule rescan' },
  { tab: 'server', title: 'Organize show folders', desc: 'Move loose episodes and subtitle files into show subfolders during scans', keywords: 'episodes tv shows subfolders organize' },
  { tab: 'server', title: 'Advanced program paths', desc: 'Set custom paths for ffmpeg, ffprobe and Blender', keywords: 'ffmpeg ffprobe blender executable binary path' },
];

function tabMeta(id) {
  return TABS.find((t) => t.id === id);
}

export async function settingsView({ params }) {
  const tab = params[0] ?? TABS[0].id;
  if (!TABS.some((t) => t.id === tab)) {
    go(`/settings/${TABS[0].id}`, { replace: true });
    return {};
  }
  const view = {
    libraries: librariesTab,
    drives: drivesTab,
    devices: devicesTab,
    appearance: appearanceTab,
    locks: () => lockedFoldersTab({ libraries: state.libraries }),
  }[tab] ?? (() => serverTab(tab));

  const out = await view();

  // Live count badges for navigation items (updated gracefully when data is already in memory).
  const badges = {
    libraries: state.libraries?.length || 0,
    locks: lockState.unlocked?.length || 0,
  };

  // Search bar + instant results overlay/panel
  const searchInput = h('input', {
    type: 'search',
    placeholder: 'Search settings…',
    'aria-label': 'Search settings',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const searchResults = h('div.s-search-results', { hidden: true, role: 'region', 'aria-label': 'Matching settings' });
  const contentWrap = h('div.s-content-inner', out.el);

  const renderSearch = () => {
    const q = searchInput.value.trim().toLowerCase();
    if (!q) {
      searchResults.hidden = true;
      contentWrap.hidden = false;
      fill(searchResults);
      return;
    }
    const terms = q.split(/\s+/).filter(Boolean);
    const hits = SEARCH_INDEX.filter((item) => {
      const meta = tabMeta(item.tab);
      const hay = `${item.title} ${item.desc} ${item.keywords} ${meta?.label ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    contentWrap.hidden = true;
    searchResults.hidden = false;
    if (!hits.length) {
      fill(searchResults,
        h('div.s-card.s-search-empty',
          icon('search'),
          h('strong', `No settings match “${searchInput.value.trim()}”`),
          h('p.muted.small', 'Try searching for theme, upscaling, captions, Ollama, PIN, or ffmpeg.'),
          h('button.btn.small', { type: 'button', onclick: () => { searchInput.value = ''; renderSearch(); searchInput.focus(); } }, 'Clear search'),
        ),
      );
      return;
    }
    fill(searchResults,
      h('div.s-search-head',
        h('span.muted.small', `${hits.length} matching setting${hits.length === 1 ? '' : 's'}`),
        h('button.btn.small.ghost', { type: 'button', onclick: () => { searchInput.value = ''; renderSearch(); searchInput.focus(); } }, 'Clear'),
      ),
      h('div.s-search-list', hits.map((item) => {
        const meta = tabMeta(item.tab);
        return h('a.s-search-hit', {
          href: `#/settings/${item.tab}`,
          onclick() {
            searchInput.value = '';
            renderSearch();
          },
        },
          h('span.s-icon-tile', icon(meta?.icon ?? 'gear')),
          h('span.s-search-hit-copy',
            h('strong', item.title),
            h('span.muted.small', item.desc),
          ),
          h('span.s-search-hit-tab', meta?.label ?? item.tab, icon('chevron')),
        );
      })),
    );
  };

  searchInput.addEventListener('input', renderSearch);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && searchInput.value) {
      e.preventDefault();
      searchInput.value = '';
      renderSearch();
    } else if (e.key === 'Enter') {
      const first = searchResults.querySelector('a.s-search-hit');
      if (first) {
        e.preventDefault();
        first.click();
      }
    }
  });

  const navLink = (item) => {
    const count = badges[item.id];
    const active = item.id === tab;
    return h('a.s-nav-item', {
      href: `#/settings/${item.id}`,
      'aria-current': active ? 'page' : undefined,
      'data-tab': item.id,
    },
      icon(item.icon),
      h('span.s-nav-label', item.label),
      count ? h('span.s-nav-badge', { class: item.id === 'locks' ? 'is-accent' : undefined }, String(count)) : null,
    );
  };

  const sidebarNav = h('nav.s-nav', { 'aria-label': 'Settings sections' },
    NAV_GROUPS.map((group) => h('div.s-nav-group',
      h('div.s-nav-group-label', group.label),
      group.items.map(navLink),
    )),
  );

  // Mobile horizontal pill strip — keeps all 9 sections 1 tap away without eating half the viewport.
  const mobileNav = h('nav.s-mobile-tabs', { 'aria-label': 'Settings sections' },
    TABS.map((item) => {
      const count = badges[item.id];
      return h('a.s-mobile-tab', {
        href: `#/settings/${item.id}`,
        'aria-current': item.id === tab ? 'page' : undefined,
      },
        icon(item.icon),
        h('span', item.label),
        count ? h('span.s-nav-badge', { class: item.id === 'locks' ? 'is-accent' : undefined }, String(count)) : null,
      );
    }),
  );

  const el = h('div.settings-shell',
    h('div.settings-top',
      h('div.settings-top-titles',
        h('h1', 'Settings'),
        h('p.muted.small', 'Manage this device, media libraries, playback and server health.'),
      ),
      h('div.search-field.compact.s-search', icon('search'), searchInput),
    ),
    mobileNav,
    h('div.settings-grid',
      h('aside.settings-aside', sidebarNav),
      h('div.settings-body', searchResults, contentWrap),
    ),
  );

  // Center the active tab in the mobile horizontal strip when switching sections.
  requestAnimationFrame(() => {
    const activeMobile = mobileNav.querySelector('[aria-current="page"]');
    activeMobile?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  });

  return { el, cleanup: out.cleanup };
}

// ---------- Libraries ----------
async function librariesTab() {
  const panel = h('div.panel.s-stack');
  const status = h('div');
  const translateStatus = h('div');
  let timer;
  let translateTimer;

  const draw = async () => {
    const libs = await api('/api/libraries');
    state.libraries = libs;
    refreshLibraries().catch(() => {});
    fill(panel,
      sectionHeader({
        title: 'Libraries',
        subtitle: 'Each library points at folders on this server. Movies and TV shows stay separate so episodes group into seasons; in photos and 3D models each folder is an album.',
        scope: 'server',
        actions: libs.length ? h('div.toolbar',
          h('button.btn', { type: 'button', onclick: scanAll }, icon('refresh'), 'Scan all'),
          h('button.btn', { type: 'button', onclick: translateAll, title: 'Translate titles in other languages to English, on this computer' }, icon('translate'), 'Translate'),
          h('button.btn.primary', { type: 'button', onclick: () => editLibrary(null, draw) }, icon('plus'), 'Add library'),
        ) : null,
      }),
      status,
      translateStatus,
      libs.length
        ? h('div.list.s-list', libs.map((l) =>
            h('div.list-item.s-list-item',
              h('div.s-icon-tile', { 'data-kind': l.type }, icon(libraryIcon(l.type))),
              h('div.grow.s-item-body',
                h('div.s-item-title-row',
                  h('span.s-item-title', l.name),
                  h('span.s-tag', LIBRARY_TYPE_LABELS[l.type] ?? l.type),
                  h('span.s-tag.subtle', libraryCount(l)),
                  l.locked ? statusPill('accent', 'Unlocked') : null,
                ),
                l.wholeComputer
                  ? h('div.s-path-chips', h('span.s-path-chip.is-whole', 'This whole computer'))
                  : h('div.paths.s-path-chips', l.paths.map((p) => h('span.s-path-chip', p))),
                h('div.muted.small', l.lastScanAt ? `Last scanned ${new Date(l.lastScanAt * 1000).toLocaleString()}` : 'Not scanned yet'),
              ),
              h('div.toolbar.s-item-actions',
                h('button.btn.small', { type: 'button', 'aria-label': `Scan ${l.name}`, onclick: () => scanOne(l) }, 'Scan'),
                h('button.btn.small', { type: 'button', 'aria-label': `Edit ${l.name}`, onclick: () => editLibrary(l, draw) }, 'Edit'),
                h('button.btn.small', { type: 'button', 'aria-label': l.locked ? `Lock ${l.name} again` : `Lock ${l.name}`, onclick: () => lockLibrary(l) }, icon('lock'), 'Lock'),
                h('button.btn.small.danger', { type: 'button', 'aria-label': `Remove ${l.name}`, onclick: () => removeLibrary(l) }, 'Remove'),
              ),
            )))
        : emptyState(
            'No libraries yet',
            'Add a folder of movies, TV shows, photos or 3D models to get started. For shows, use one folder per show with season folders inside, like Shows/Severance/Season 1.',
            h('button.btn.primary', { type: 'button', onclick: () => editLibrary(null, draw) }, icon('plus'), 'Add library'),
          ),
    );
  };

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
  const pollTranslate = async (asked = false) => {
    clearTimeout(translateTimer);
    let t;
    try {
      t = await api('/api/translate');
    } catch {
      return;
    }
    fill(translateStatus, translationStatus(t, asked || translating));
    if (t.running) {
      translating = true;
      translateTimer = setTimeout(() => pollTranslate(), 1500);
    } else if (translating) {
      translating = false;
      refreshLibraries().catch(() => {});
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
  let scanClosed = false;
  const poll = async () => {
    clearTimeout(timer);
    let s;
    try {
      s = await api('/api/scan');
    } catch {
      return;
    }
    if (scanClosed) return;
    fill(status, scanStatus(s));
    if (s.running) {
      wasRunning = true;
      timer = setTimeout(poll, 1500);
    } else if (wasRunning) {
      wasRunning = false;
      draw();
      timer = setTimeout(poll, 10000);
    } else {
      timer = setTimeout(poll, 10000);
    }
  };

  const unsubLock = onLockChange(() => draw());
  await draw();
  poll();
  pollTranslate();
  return { el: panel, cleanup: () => { scanClosed = true; clearTimeout(timer); clearTimeout(translateTimer); unsubLock(); } };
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
  if (!t.running && !t.finishedAt && !asked) return h('div');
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
  if (!s.running && (!s.finishedAt || !state.libraries.length)) return h('div');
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

function editLibrary(lib, onSaved) {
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
      h('span.s-icon-tile', { 'data-kind': opt.value }, icon(opt.icon)),
      h('span.s-type-card-copy',
        h('strong', opt.label),
        h('span.muted.small', opt.hint),
      ),
    );
  });

  const paths = h('div.path-list');
  const wholeHelp = h('span.s-row-desc');
  const { row: wholeRow, input: whole } = switchRow({
    label: 'Search this whole computer',
    description: '',
    checked: !!lib?.wholeComputer,
    onchange: () => syncKind(),
  });
  wholeRow.querySelector('.s-row-copy').append(wholeHelp);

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

  const folderField = h('div.field', h('span.muted.small', 'Folders'), dropZone, paths,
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
      h('legend.muted.small', lib ? 'Library type (locked after creation)' : 'What does this library contain?'),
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

// ---------- Storage & drives ----------
async function drivesTab() {
  const rows = h('div');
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

  const draw = async () => {
    const mounts = await api('/api/fs/mounts');
    fill(rows, mounts.length
      ? h('div.list.s-list', mounts.map((mount) => h('div.list-item.s-list-item',
          h('div.s-icon-tile', icon('drive')),
          h('div.grow.s-item-body',
            h('div.paths.s-mono', mount.path),
            h('div.muted.small', 'Mounted server location'),
          ),
          h('button.btn.small', { type: 'button', 'aria-label': `Unmount ${mount.path}`, async onclick() {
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
          } }, 'Unmount'),
        )))
      : emptyState(
          'No drives mounted yet',
          'Mount external drives, network shares or extra folders so they appear quickly in file search and library setup.',
          h('button.btn.primary', { type: 'button', onclick: openMount }, icon('plus'), 'Mount drive'),
        ));
  };

  await draw();
  return {
    el: h('div.panel.s-stack',
      sectionHeader({
        title: 'Storage & drives',
        subtitle: 'Mount a drive or folder accessible to the server to use it in file search and library setup.',
        scope: 'server',
        actions: h('button.btn.primary', { type: 'button', onclick: openMount }, icon('plus'), 'Mount drive'),
      }),
      rows,
    ),
  };
}

// ---------- Devices ----------
async function devicesTab() {
  const panel = h('div.panel.s-stack');
  const local = state.me.local;

  const draw = async () => {
    const devices = await api('/api/devices');
    fill(panel,
      sectionHeader({
        title: 'Devices',
        subtitle: local
          ? 'Pair another computer with a browser link, or use the QR code or pairing code on any device. Devices stay paired until you remove them.'
          : 'Devices that can watch on this server. New devices are paired from the computer running Rubicon.',
        scope: 'both',
        actions: local
          ? h('button.btn.primary', { type: 'button', onclick: () => openPairDialog(draw) }, icon('qr'), 'Pair a device')
          : null,
      }),
      settingCard({
        title: 'Paired devices',
        scope: 'server',
        badge: devices.length ? h('span.s-tag.subtle', `${devices.length} paired`) : null,
      },
        devices.length
          ? h('div.list.s-list', devices.map((d) =>
              h('div.list-item.s-list-item',
                h('div.s-icon-tile', { class: d.current ? 'is-accent' : undefined }, icon(/iPhone|iPad|Android/.test(d.name) ? 'phone' : 'laptop')),
                h('div.grow.s-item-body',
                  h('div.s-item-title-row',
                    h('span.s-item-title', d.name),
                    d.current ? statusPill('ok', 'This device') : null,
                  ),
                  h('div.muted.small', `Paired ${new Date(d.pairedAt * 1000).toLocaleDateString()} · Last used ${ago(d.lastSeen)}`),
                ),
                h('div.toolbar.s-item-actions',
                  h('button.btn.small.danger', { type: 'button', onclick: () => remove(d) }, d.current ? 'Unpair this device' : 'Remove'),
                ),
              )))
          : emptyState(
              'No paired devices yet',
              local
                ? 'Pair a phone, tablet or another computer to watch here. Use Pair a device for the QR code or link.'
                : 'New devices are paired from the computer running Rubicon.',
              local
                ? h('button.btn.primary', { type: 'button', onclick: () => openPairDialog(draw) }, icon('qr'), 'Pair a device')
                : null,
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
    const savedPill = h('span.s-saved-note', { role: 'status' });
    let savedTimer;
    const flashSaved = () => {
      savedPill.textContent = 'Saved on this device';
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => { savedPill.textContent = ''; }, 2500);
    };

    const autoplayRow = switchRow({
      label: 'Autoplay next video',
      description: 'Automatically play the next episode or video when the current one finishes.',
      checked: store.get('autoplay', true),
      onchange: (e) => {
        store.set('autoplay', e.target.checked);
        flashSaved();
      },
    });

    const splashRow = switchRow({
      label: 'Show the privacy screen when Rubicon opens',
      description: 'Nothing from your library appears until you choose to go in, even in a tab the browser reopens on its own.',
      checked: splashOn,
      onchange: (e) => {
        store.set('splash', e.target.checked);
        if (touch) store.set('mobileSplashSeen', !e.target.checked);
        flashSaved();
      },
    });

    return settingCard({
      title: 'On this device',
      description: 'These preferences are stored only in this browser and do not affect other devices.',
      scope: 'device',
      action: savedPill,
    },
      h('div.s-rows', autoplayRow.row, splashRow.row),
      touch ? h('div.s-card-foot', homeShortcutHelp()) : null,
    );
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

  const badgeSlot = h('span');
  const versionPill = h('span.s-tag.subtle.s-mono');
  const details = h('p.s-card-desc', { role: 'status' });
  const checked = h('p.muted.small', { style: { margin: 0 } });
  const error = h('p.error-text', { role: 'alert', hidden: true });
  const refresh = h('button.btn.primary', { type: 'button', hidden: true, onclick: () => location.reload() }, icon('refresh'), 'Reload Rubicon');
  const check = h('button.btn', { type: 'button', onclick: () => change('POST', '/api/updates/check') }, icon('refresh'), 'Check and install updates');

  const autoSwitch = switchRow({
    label: 'Install updates automatically',
    description: 'Checks for new releases and installs them when no one is actively streaming.',
    checked: status.automatic,
    disabled: !status.available,
    onchange: () => change('PUT', '/api/updates', { automatic: autoSwitch.input.checked }),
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
    const pillInfo = updated
      ? ['ok', 'Update ready · Reload']
      : !status.available
        ? ['muted', 'Unavailable']
        : status.phase === 'current'
          ? ['ok', 'Up to date']
          : working.has(status.phase)
            ? ['accent', status.phase[0].toUpperCase() + status.phase.slice(1) + '…']
            : status.phase === 'failed'
              ? ['bad', 'Failed']
              : status.phase === 'blocked'
                ? ['warn', 'Blocked']
                : ['info', status.automatic ? 'Auto on' : 'Manual'];

    fill(badgeSlot, statusPill(pillInfo[0], pillInfo[1]));
    versionPill.hidden = !commit;
    versionPill.textContent = commit ? `v ${commit.slice(0, 7)}` : '';
    details.textContent = updated
      ? `Rubicon updated to ${status.commit.slice(0, 7)}. Reload to use the latest interface.`
      : status.available ? messages[status.phase] : 'Updates are unavailable for this server launch.';
    checked.hidden = !status.checkedAt || updated;
    checked.textContent = status.checkedAt ? `Last checked ${new Date(status.checkedAt).toLocaleString()}` : '';
    autoSwitch.input.checked = status.automatic;
    autoSwitch.input.disabled = !status.available;
    autoSwitch.row.classList.toggle('is-disabled', !status.available);
    check.disabled = !status.available || working.has(status.phase);
    refresh.hidden = !updated;
  }

  function schedule() {
    if (!closed && status.available && (status.automatic || working.has(status.phase))) {
      timer = setTimeout(poll, 2000);
    }
  }

  async function poll() {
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

  async function change(method, url, body) {
    clearTimeout(timer);
    request?.abort();
    request = new AbortController();
    const signal = request.signal;
    autoSwitch.input.disabled = check.disabled = true;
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
        draw();
        schedule();
      }
    }
  }

  draw();
  schedule();

  return {
    el: settingCard({
      title: 'Software updates',
      badge: h('span.s-inline-badges', badgeSlot, versionPill),
      action: status.available ? h('div.toolbar', check, refresh) : null,
    },
      details,
      checked,
      error,
      status.available ? h('div.s-rows', autoSwitch.row) : null,
    ),
    cleanup() {
      closed = true;
      clearTimeout(timer);
      request?.abort();
    },
  };
}

// ---------- Subtitle appearance with live cinema preview ----------
const DEFAULT_TEXT_STYLE = { size: 100, background: 72, lift: 0 };

function subtitleAppearanceSection() {
  const settings = { ...DEFAULT_TEXT_STYLE, ...store.get('textStyle', {}) };
  const saved = h('span.s-saved-note', { role: 'status' });
  let savedTimer;
  const flashSaved = (msg = 'Saved on this device') => {
    saved.textContent = msg;
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { saved.textContent = ''; }, 2400);
  };

  const previewCaption = h('span.s-sub-sample', 'I think this is the beginning\nof a beautiful friendship.');
  const previewStage = h('div.s-sub-preview', { 'aria-hidden': 'true' },
    h('div.s-sub-preview-label', 'Live preview'),
    h('div.s-sub-preview-track', previewCaption),
  );

  const syncPreview = () => {
    previewCaption.style.fontSize = `${Math.round(16 * (settings.size / 100))}px`;
    previewCaption.style.background = `rgb(0 0 0 / ${settings.background}%)`;
    previewStage.style.setProperty('--sub-lift', `${settings.lift}%`);
  };

  const sliders = [];
  const slider = (label, key, min, max, step, unit) => {
    const out = h('output.s-range-val', settings[key] + unit);
    const input = h('input.s-range', {
      type: 'range', min, max, step, value: settings[key], 'aria-label': label,
      oninput() {
        settings[key] = input.valueAsNumber;
        out.textContent = settings[key] + unit;
        store.set('textStyle', settings);
        syncPreview();
        flashSaved();
      },
    });
    sliders.push({ key, unit, input, out });
    return h('label.s-slider-field',
      h('span.s-slider-head', h('span', label), out),
      input,
    );
  };

  const resetBtn = h('button.btn.small.ghost', {
    type: 'button',
    onclick() {
      Object.assign(settings, DEFAULT_TEXT_STYLE);
      store.set('textStyle', settings);
      for (const s of sliders) {
        s.input.value = String(settings[s.key]);
        s.out.textContent = settings[s.key] + s.unit;
      }
      syncPreview();
      flashSaved('Reset to defaults');
    },
  }, icon('reset'), 'Reset');

  syncPreview();

  return settingCard({
    title: 'Subtitle appearance',
    description: 'Customize how subtitles look in the video player on this browser.',
    scope: 'device',
    action: h('div.toolbar', saved, resetBtn),
  },
    previewStage,
    h('div.s-sliders',
      slider('Size', 'size', 75, 175, 5, '%'),
      slider('Background opacity', 'background', 0, 100, 1, '%'),
      slider('Raise by', 'lift', 0, 40, 1, '%'),
    ),
  );
}

// ---------- Automatic captions ----------
function captionSetup(initial, config, local, onDirtyCheck) {
  let status = initial ?? {
    phase: 'idle',
    enabled: Boolean(config.autoCaptions && config.captionModelPath),
    message: null,
    whisperPath: config.whisperPath,
    captionModelPath: config.captionModelPath,
  };
  let timer;
  const request = new AbortController();
  const { signal } = request;
  const whisper = h('input', { type: 'text', value: config.whisperPath, placeholder: 'whisper-cli', disabled: !local });
  const model = h('input', { type: 'text', value: config.captionModelPath, placeholder: 'Path to ggml-base.bin', disabled: !local });
  const detail = h('p.s-card-desc', { role: 'status' });
  const pillSlot = h('span');
  const toggleBtn = h('button.btn.primary', { type: 'button', onclick: toggle }, 'Enable automatic captions');
  const progressBar = h('progress.s-indeterminate', { hidden: true });
  let savedWhisper = config.whisperPath;
  let savedModel = config.captionModelPath;

  function draw(next) {
    status = next;
    const installing = status?.phase === 'installing';
    const enabled = Boolean(status?.enabled);
    toggleBtn.disabled = installing;
    if (local) whisper.disabled = model.disabled = installing;
    toggleBtn.className = enabled ? 'btn' : 'btn primary';
    toggleBtn.textContent = installing
      ? 'Installing…'
      : enabled
        ? 'Turn off automatic captions'
        : status?.phase === 'failed'
          ? 'Retry automatic captions'
          : 'Enable automatic captions';
    progressBar.hidden = !installing;
    fill(pillSlot, installing
      ? statusPill('accent', 'Installing…')
      : enabled
        ? statusPill('ok', 'Enabled')
        : status?.phase === 'failed'
          ? statusPill('bad', 'Failed')
          : status?.phase === 'ready'
            ? statusPill('info', 'Installed · Off')
            : statusPill('muted', 'Not installed'));
    if (local && status?.phase === 'ready') {
      whisper.value = savedWhisper = status.whisperPath;
      model.value = savedModel = status.captionModelPath;
      onDirtyCheck?.();
    }
    detail.textContent = status?.message ?? (enabled
      ? 'Automatic captions are enabled. Movies without English captions are generated in the background.'
      : status?.phase === 'ready'
        ? 'Automatic captions are installed and currently off.'
        : 'One click installs whisper.cpp and the multilingual model on the server and starts generating captions.');
    if (installing) timer = setTimeout(poll, 1000);
  }

  async function poll() {
    try {
      const next = await api('/api/captions/setup', { signal });
      if (!signal.aborted) draw(next);
    } catch {
      if (signal.aborted) return;
      detail.textContent = 'Waiting for Rubicon to reconnect…';
      timer = setTimeout(poll, 2000);
    }
  }

  async function toggle() {
    toggleBtn.disabled = true;
    if (local) whisper.disabled = model.disabled = true;
    detail.textContent = '';
    try {
      if (status?.enabled) {
        await api('/api/settings', { method: 'PUT', body: { autoCaptions: false }, signal });
        const next = await api('/api/captions/setup', { signal });
        if (!signal.aborted) draw(next);
      } else {
        const next = await api('/api/captions/setup', { method: 'POST', signal });
        if (!signal.aborted) draw(next);
      }
    } catch (err) {
      if (signal.aborted) return;
      toggleBtn.disabled = false;
      if (local) whisper.disabled = model.disabled = false;
      detail.textContent = err.message;
    }
  }

  draw(status);

  const el = h('div.s-stack',
    settingCard({
      title: 'Automatic movie captions',
      description: 'Rubicon generates English captions for movie dialogue locally on the server computer.',
      scope: 'server',
      badge: pillSlot,
      action: toggleBtn,
    },
      detail,
      progressBar,
      local
        ? h('details.advanced.s-details',
            h('summary', icon('chevron'), 'Advanced caption settings'),
            h('div.s-details-body',
              h('p.muted.small', { style: { margin: 0 } }, 'Use a custom whisper.cpp executable or GGML model path on this computer.'),
              h('div.form-row', h('label.field', 'Whisper executable', whisper), h('label.field', 'Model file', model)),
            ),
          )
        : h('p.muted.small.s-local-note', icon('lock'), 'Custom whisper.cpp executable and model file paths can only be changed on the computer running Rubicon.'),
    ),
    subtitleAppearanceSection(),
  );

  return {
    el,
    isDirty() {
      if (!local || model.disabled) return false;
      return whisper.value.trim() !== savedWhisper || model.value.trim() !== savedModel;
    },
    reset() {
      whisper.value = savedWhisper;
      model.value = savedModel;
    },
    commit() {
      savedWhisper = whisper.value.trim();
      savedModel = model.value.trim();
    },
    settings() {
      if (!local || model.disabled) return {};
      const whisperPath = whisper.value.trim();
      const captionModelPath = model.value.trim();
      return {
        ...(whisperPath === savedWhisper ? {} : { whisperPath }),
        ...(captionModelPath === savedModel ? {} : { captionModelPath }),
      };
    },
    cleanup() {
      clearTimeout(timer);
      request.abort();
    },
  };
}

// ---------- Server / Playback / Language / Captions ----------
const HW_INFO = {
  none: { title: 'Processor (CPU)', sub: 'Works everywhere' },
  nvenc: { title: 'NVIDIA NVENC', sub: 'NVIDIA graphics card' },
  qsv: { title: 'Intel Quick Sync', sub: 'Intel integrated or Arc GPU' },
  vaapi: { title: 'VAAPI', sub: 'Linux · Intel or AMD GPU' },
  amf: { title: 'AMD AMF', sub: 'Windows · AMD graphics' },
  videotoolbox: { title: 'Apple VideoToolbox', sub: 'macOS hardware encoder' },
};

const HW_LABELS = {
  none: 'Processor (works everywhere)',
  nvenc: 'NVIDIA graphics (NVENC)',
  qsv: 'Intel graphics (Quick Sync)',
  vaapi: 'VAAPI (Linux, Intel or AMD)',
  amf: 'AMD graphics (AMF, Windows)',
  videotoolbox: 'Apple VideoToolbox (macOS)',
};

const SCAN_PRESETS = [
  { label: 'Never', minutes: 0 },
  { label: '15 min', minutes: 15 },
  { label: 'Hourly', minutes: 60 },
  { label: '6 hours', minutes: 360 },
  { label: 'Daily', minutes: 1440 },
];

async function serverTab(tab) {
  let [s, update] = await Promise.all([api('/api/settings'), api('/api/updates')]);
  const updates = tab === 'server' ? softwareUpdates(update, s.commit) : null;
  let c = { ...s.config };
  const programs = s.canChangePrograms;

  const error = h('p.error-text', { role: 'alert', hidden: true });
  let bar;
  const checkDirty = () => {
    if (!bar) return;
    bar.setDirty(computeDirty());
  };

  const captions = tab !== 'captions' ? null : captionSetup(await api('/api/captions/setup').catch(() => null), c, programs, checkDirty);

  // Playback controls
  let selectedHw = c.hwAccel;
  const hwGroupName = uid('hw');
  const hwRadios = [];
  const hwGrid = h('div.s-choice-grid', s.hwAccelOptions.map((o) => {
    const info = HW_INFO[o] ?? { title: HW_LABELS[o] ?? o, sub: '' };
    const radio = h('input', {
      type: 'radio',
      name: hwGroupName,
      value: o,
      checked: o === selectedHw,
      onchange() {
        selectedHw = o;
        syncVaapi();
        checkDirty();
      },
    });
    const activeBadge = h('span');
    hwRadios.push({ value: o, radio, activeBadge });
    return h('label.s-choice-card',
      radio,
      h('span.s-choice-head',
        h('strong', info.title),
        activeBadge,
      ),
      info.sub ? h('span.muted.small', info.sub) : null,
    );
  }));
  const syncActiveHwBadges = () => {
    for (const item of hwRadios) {
      fill(item.activeBadge, item.value === s.hwAccelActive ? statusPill('ok', 'Active') : null);
    }
  };
  syncActiveHwBadges();

  const vaapi = h('input', { type: 'text', value: c.vaapiDevice, placeholder: '/dev/dri/renderD128', spellcheck: 'false' });
  const vaapiRow = h('label.field.s-vaapi-row', 'VAAPI render device', vaapi);
  const syncVaapi = () => { vaapiRow.hidden = selectedHw !== 'vaapi'; };
  syncVaapi();

  const maxTStepper = stepper({ min: 1, max: 64, value: c.maxTranscodes, label: 'Most streams converting at once', onchange: checkDirty });
  const upscaleAvail = !!s.upscale?.available;
  const upscaleRow = switchRow({
    label: 'Upscale videos below 1080p',
    description: upscaleAvail
      ? 'Uses GPU upscaling to sharpen lower-resolution video during playback.'
      : `Unavailable on this computer (${s.upscale?.reason ?? 'unavailable'}).`,
    checked: c.upscale,
    disabled: !upscaleAvail,
    badge: upscaleAvail ? statusPill('ok', 'Available') : statusPill('muted', 'Unavailable'),
    onchange: checkDirty,
  });

  // Language controls
  const englishRow = switchRow({
    label: 'Show titles in English',
    description: 'Titles in Japanese, Chinese, Korean, Cyrillic and other scripts are translated once locally and saved — nothing leaves your computer.',
    checked: c.translateTitles,
    onchange: checkDirty,
  });
  const ollamaUrl = h('input', { type: 'url', value: c.ollamaUrl, placeholder: 'http://127.0.0.1:11434/v1', disabled: !programs, spellcheck: 'false' });
  const modelListId = uid('local-models');
  const modelList = h('datalist', { id: modelListId });
  const translateModel = h('input', { type: 'text', value: c.translateModel, list: modelListId, disabled: !programs, spellcheck: 'false' });
  const modelStatus = h('p.muted.small', { role: 'status', style: { margin: 0 } });
  const modelChips = h('div.s-chip-row', { hidden: true });
  const pullChipHost = h('div');
  const syncPullChip = () => {
    const modelName = translateModel.value.trim() || c.translateModel || 'qwen2.5:7b';
    fill(pullChipHost, copyChip(`ollama pull ${modelName}`, 'Copy ollama pull command'));
  };
  syncPullChip();
  translateModel.addEventListener('input', () => {
    syncPullChip();
    syncSelectedModelChip();
  });

  let detectedModels = [];
  const syncSelectedModelChip = () => {
    const cur = translateModel.value.trim();
    for (const btn of modelChips.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.model === cur));
    }
  };
  const renderModelChips = () => {
    if (!detectedModels.length) {
      modelChips.hidden = true;
      fill(modelChips);
      return;
    }
    modelChips.hidden = false;
    fill(modelChips, detectedModels.slice(0, 12).map((m) =>
      h('button.s-preset-pill', {
        type: 'button',
        'data-model': m,
        'aria-pressed': String(translateModel.value.trim() === m),
        disabled: !programs,
        onclick() {
          translateModel.value = m;
          syncPullChip();
          syncSelectedModelChip();
          checkDirty();
        },
      }, m),
    ));
  };

  const detectBtn = h('button.btn', {
    type: 'button',
    style: { flex: '0 0 auto' },
    onclick: () => detectModels(true),
  }, icon('refresh'), 'Detect models');

  const detectModels = async (announceEmpty = false) => {
    detectBtn.disabled = true;
    try {
      const q = programs && ollamaUrl.value.trim() ? `?url=${encodeURIComponent(ollamaUrl.value.trim())}` : '';
      const { models } = await api(`/api/translate/models${q}`);
      detectedModels = models;
      fill(modelList, models.map((m) => h('option', { value: m })));
      renderModelChips();
      if (models.length) {
        modelStatus.textContent = `Detected ${models.length} local model${models.length === 1 ? '' : 's'}. Click one to select it.`;
      } else if (announceEmpty) {
        modelStatus.textContent = 'No local models detected. Make sure Ollama or your local OpenAI-compatible server is running.';
      }
    } catch (err) {
      if (announceEmpty) modelStatus.textContent = err.message;
    } finally {
      detectBtn.disabled = false;
    }
  };
  if (tab === 'language') void detectModels(false);

  // Server controls
  const interval = h('input', { type: 'number', min: 0, max: 7 * 24 * 60, value: c.scanIntervalMinutes });
  const presetBtns = SCAN_PRESETS.map((p) =>
    h('button.s-preset-pill', {
      type: 'button',
      'aria-pressed': String(Number(interval.value) === p.minutes),
      onclick() {
        interval.value = String(p.minutes);
        syncScanPresets();
        checkDirty();
      },
    }, p.label),
  );
  const syncScanPresets = () => {
    const val = Number(interval.value);
    SCAN_PRESETS.forEach((p, i) => presetBtns[i].setAttribute('aria-pressed', String(val === p.minutes)));
  };
  interval.addEventListener('input', syncScanPresets);

  const organizeRow = switchRow({
    label: 'Organize show folders automatically',
    description: 'Move loose episodes and their subtitle files into show subfolders during scans.',
    checked: c.organizeShows,
    onchange: checkDirty,
  });
  const ffmpegPath = h('input', { type: 'text', value: c.ffmpegPath, placeholder: s.ffmpegResolved.ffmpeg, disabled: !programs, spellcheck: 'false' });
  const ffprobePath = h('input', { type: 'text', value: c.ffprobePath, placeholder: s.ffmpegResolved.ffprobe, disabled: !programs, spellcheck: 'false' });
  const blenderPath = h('input', { type: 'text', value: c.blenderPath, placeholder: 'blender', disabled: !programs, spellcheck: 'false' });

  function computeDirty() {
    if (tab === 'playback') {
      return selectedHw !== c.hwAccel
        || vaapi.value.trim() !== c.vaapiDevice
        || Number(maxTStepper.input.value) !== c.maxTranscodes
        || upscaleRow.input.checked !== c.upscale;
    }
    if (tab === 'language') {
      return englishRow.input.checked !== c.translateTitles
        || (programs && (ollamaUrl.value.trim() !== c.ollamaUrl || translateModel.value.trim() !== c.translateModel));
    }
    if (tab === 'captions') {
      return captions ? captions.isDirty() : false;
    }
    return Number(interval.value) !== c.scanIntervalMinutes
      || organizeRow.input.checked !== c.organizeShows
      || (programs && (
        ffmpegPath.value.trim() !== c.ffmpegPath
        || ffprobePath.value.trim() !== c.ffprobePath
        || blenderPath.value.trim() !== c.blenderPath
      ));
  }

  function discardChanges() {
    error.hidden = true;
    error.textContent = '';
    if (tab === 'playback') {
      selectedHw = c.hwAccel;
      for (const r of hwRadios) r.radio.checked = r.value === selectedHw;
      vaapi.value = c.vaapiDevice;
      syncVaapi();
      maxTStepper.input.value = String(c.maxTranscodes);
      maxTStepper.sync();
      upscaleRow.input.checked = c.upscale;
    } else if (tab === 'language') {
      englishRow.input.checked = c.translateTitles;
      ollamaUrl.value = c.ollamaUrl;
      translateModel.value = c.translateModel;
      syncPullChip();
      syncSelectedModelChip();
    } else if (tab === 'captions') {
      captions?.reset();
    } else {
      interval.value = String(c.scanIntervalMinutes);
      syncScanPresets();
      organizeRow.input.checked = c.organizeShows;
      ffmpegPath.value = c.ffmpegPath;
      ffprobePath.value = c.ffprobePath;
      blenderPath.value = c.blenderPath;
    }
    checkDirty();
  }

  bar = saveBar({ onDiscard: discardChanges, submitLabel: 'Save changes' });

  // Live playback status summary strip
  const playbackSummary = h('div.s-stats-strip');
  const drawPlaybackSummary = () => {
    const hwOk = s.hwAccelActive === c.hwAccel;
    fill(playbackSummary,
      h('div.s-stat',
        h('span.s-stat-label', 'Active encoder'),
        h('div.s-stat-val',
          statusPill(hwOk ? 'ok' : 'warn', HW_INFO[s.hwAccelActive]?.title ?? s.hwAccelActive),
          !hwOk ? h('span.muted.small', `Fallback from ${HW_INFO[c.hwAccel]?.title ?? c.hwAccel}`) : null,
        ),
      ),
      h('div.s-stat',
        h('span.s-stat-label', 'GPU upscaling'),
        h('div.s-stat-val', statusPill(s.upscale?.available ? 'ok' : 'muted', s.upscale?.available ? 'Available' : (s.upscale?.reason ?? 'Unavailable'))),
      ),
      h('div.s-stat',
        h('span.s-stat-label', 'Streams converting'),
        h('div.s-stat-val', h('strong.s-stat-num', `${s.activeTranscodes} / ${c.maxTranscodes}`)),
      ),
    );
  };
  if (tab === 'playback') drawPlaybackSummary();

  // Live server health grid
  const serverHealthCard = h('div');
  const drawServerHealth = () => {
    const hwOk = s.hwAccelActive === c.hwAccel;
    fill(serverHealthCard,
      settingCard({
        title: 'System health',
        description: 'Live runtime diagnostics for media decoding, hardware acceleration and storage.',
      },
        h('div.s-health-grid',
          healthTile('ffmpeg', s.versions.ffmpeg ? 'ok' : 'bad', s.versions.ffmpeg || `Not found at “${s.ffmpegResolved.ffmpeg}”`),
          healthTile('ffprobe', s.versions.ffprobe ? 'ok' : 'bad', s.versions.ffprobe || `Not found at “${s.ffmpegResolved.ffprobe}”`),
          healthTile('Converting with', hwOk ? 'ok' : 'warn', hwOk
            ? (HW_LABELS[s.hwAccelActive] ?? s.hwAccelActive)
            : `${HW_LABELS[s.hwAccelActive] ?? s.hwAccelActive} (fallback)`),
          healthTile('Upscaling', s.upscale?.available ? 'ok' : 'muted', s.upscale?.available ? 'Available' : (s.upscale?.reason ?? 'Unavailable')),
          healthTile('Streams converting now', s.activeTranscodes > 0 ? 'accent' : 'info', `${s.activeTranscodes} of ${c.maxTranscodes} slots in use`),
          healthTile('Platform', 'info', `${s.platform} · Node ${s.node}`),
        ),
        h('div.s-meta-rows',
          h('div.s-meta-row',
            h('span.muted.small', 'Server address'),
            h('div.s-meta-val', h('code', `${c.host}:${c.port}`), h('span.muted.small', `Change in ${s.configFile}, then restart`)),
          ),
          h('div.s-meta-row',
            h('span.muted.small', 'Data folder'),
            copyChip(s.dataDir, 'Copy data folder path'),
          ),
        ),
      ),
    );
  };
  if (tab === 'server') drawServerHealth();

  const headerMap = {
    playback: { title: 'Playback & quality', subtitle: 'Control hardware-accelerated video conversion, concurrency limits and GPU upscaling.', scope: 'server' },
    captions: { title: 'Subtitles & captions', subtitle: 'Set up local automatic English captions and tailor subtitle appearance for this device.', scope: 'both' },
    language: { title: 'Language & translation', subtitle: 'Translate non-English library titles privately on this computer using a local model.', scope: 'server' },
    server: { title: 'Server & updates', subtitle: 'Monitor system health, manage automatic updates and tune background scanning.', scope: 'server' },
  };

  const form = h('form.s-stack', {
    oninput: checkDirty,
    oninvalid(e) {
      error.textContent = e.target.validationMessage;
      error.hidden = false;
    },
    async onsubmit(e) {
      e.preventDefault();
      error.hidden = true;
      error.textContent = '';
      bar.setSaving(true);
      try {
        const body = tab === 'playback' ? {
          hwAccel: selectedHw,
          vaapiDevice: vaapi.value.trim(),
          maxTranscodes: Number(maxTStepper.input.value),
          upscale: upscaleRow.input.checked,
        } : tab === 'language' ? {
          translateTitles: englishRow.input.checked,
          ...(programs ? { ollamaUrl: ollamaUrl.value.trim(), translateModel: translateModel.value.trim() } : {}),
        } : tab === 'captions' ? captions.settings() : {
          scanIntervalMinutes: Number(interval.value),
          organizeShows: organizeRow.input.checked,
          ...(programs ? { ffmpegPath: ffmpegPath.value.trim(), ffprobePath: ffprobePath.value.trim(), blenderPath: blenderPath.value.trim() } : {}),
        };
        await api('/api/settings', { method: 'PUT', body });
        s = await api('/api/settings');
        c = { ...s.config };
        captions?.commit();
        if (tab === 'playback') {
          drawPlaybackSummary();
          syncActiveHwBadges();
        }
        if (tab === 'server') drawServerHealth();
        checkDirty();
        toast('Settings saved');
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        bar.setSaving(false);
      }
    },
  },
    tab === 'playback' ? [
      playbackSummary,
      settingCard({
        title: 'Hardware conversion',
        description: 'Videos the browser cannot play directly are converted on the fly. A graphics card keeps CPU usage low; if the chosen encoder is unavailable, Rubicon falls back to the processor.',
      },
        hwGrid,
        vaapiRow,
        h('div.s-row',
          h('div.s-row-copy',
            h('span.s-row-title', 'Most streams converting at once'),
            h('span.s-row-desc', 'Caps simultaneous video transcodes so the server stays responsive.'),
          ),
          maxTStepper.el,
        ),
      ),
      settingCard({
        title: 'Video upscaling',
      }, h('div.s-rows', upscaleRow.row)),
    ] : tab === 'language' ? [
      settingCard({
        title: 'English titles',
      },
        h('div.s-rows', englishRow.row),
        h('div.s-helper-box',
          h('span.muted.small', 'Pull the configured model in Ollama:'),
          pullChipHost,
        ),
      ),
      settingCard({
        title: 'Local model server',
        description: 'Connect to Ollama or any local OpenAI-compatible /v1 endpoint running on this computer.',
        scope: !programs ? 'local' : undefined,
        action: programs ? detectBtn : null,
      },
        h('div.form-row',
          h('label.field', 'Local endpoint (Ollama or /v1)', ollamaUrl),
          h('label.field', 'Translation model', translateModel, modelList),
        ),
        modelChips,
        modelStatus,
        !programs ? h('p.muted.small.s-local-note', icon('lock'), 'Local endpoint and model settings can only be changed on the computer running Rubicon.') : null,
      ),
    ] : tab === 'captions' ? [
      captions.el,
    ] : [
      serverHealthCard,
      updates?.el,
      settingCard({
        title: 'Scanning & organization',
        description: 'Control how often Rubicon checks library folders for new or removed files.',
      },
        h('div.s-field-block',
          h('div.s-field-head',
            h('span.s-row-title', 'Automatic rescan interval'),
            h('span.s-row-desc', 'Set to 0 to scan only when you click Scan.'),
          ),
          h('div.s-chip-row', presetBtns),
          h('label.field.s-inline-number', 'Custom interval (minutes)', interval),
        ),
        h('div.s-rows', organizeRow.row),
      ),
      settingCard({
        title: 'Advanced program paths',
        scope: !programs ? 'local' : undefined,
      },
        h('details.advanced.s-details',
          h('summary', icon('chevron'), 'Configure custom ffmpeg, ffprobe & Blender paths'),
          h('div.s-details-body',
            h('p.muted.small', { style: { margin: 0 } }, programs
              ? 'Leave empty to use the copy in the app’s bin folder or the one on PATH. Blender, if installed, opens .blend files in the 3D viewer.'
              : 'These can only be changed on the computer running Rubicon.'),
            h('div.form-row', h('label.field', 'ffmpeg', ffmpegPath), h('label.field', 'ffprobe', ffprobePath)),
            h('div.form-row', h('label.field', 'Blender', blenderPath)),
          ),
        ),
      ),
    ],
    error,
    (tab !== 'captions' || programs) ? bar.el : null,
  );

  const el = h('div.panel.s-stack',
    sectionHeader(headerMap[tab]),
    form,
  );

  return { el, cleanup() { updates?.cleanup(); captions?.cleanup(); } };
}

function healthTile(label, kind, value) {
  return h('div.s-health-tile',
    h('div.s-health-head',
      h('span.s-health-label', label),
      h(`span.s-dot.${kind}`, { 'aria-hidden': 'true' }),
    ),
    h('div.s-health-val', { class: kind === 'bad' ? 'bad' : kind === 'ok' ? 'ok' : undefined }, value),
  );
}
