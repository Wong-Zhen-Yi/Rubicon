import { api, confirmDialog, fill, h, icon, libraryCount, libraryIcon, store, toast, uid } from './lib.js';
import { emptyState, go, refreshLibraries, state } from './app.js';
import { homeShortcutHelp, openPairDialog } from './pair.js';
import { appearanceTab } from './preferences.js';
import { chooseStorage } from './storage.js';
import { lockedFoldersTab } from './lock.js';

// Devices comes first, and is where Settings opens, so paired devices are easy to check.
const TABS = [
  ['devices', 'Devices'],
  ['libraries', 'Libraries'],
  ['drives', 'Storage & drives'],
  ['playback', 'Playback & quality'],
  ['captions', 'Subtitles & captions'],
  ['language', 'Language & translation'],
  ['appearance', 'Appearance'],
  ['locks', 'Locked folders'],
  ['server', 'Server & updates'],
];

export async function settingsView({ params }) {
  const tab = params[0] ?? TABS[0][0];
  if (!TABS.some(([k]) => k === tab)) {
    go(`/settings/${TABS[0][0]}`);
    return {};
  }
  const view = { libraries: librariesTab, drives: drivesTab, devices: devicesTab, appearance: appearanceTab, locks: lockedFoldersTab }[tab] ?? (() => serverTab(tab));
  const out = await view();
  const el = h('div',
    h('div.page-head', h('h1', 'Settings')),
    h('nav.tabs', { 'aria-label': 'Settings sections' },
      TABS.map(([k, label]) => h('a', { href: `#/settings/${k}`, 'aria-current': k === tab ? 'page' : undefined }, label))),
    out.el,
  );
  return { el, cleanup: out.cleanup };
}

// ---------- Libraries ----------
async function librariesTab() {
  const panel = h('div.panel');
  const status = h('div');
  const translateStatus = h('div');
  let timer;
  let translateTimer;

  const draw = async () => {
    const libs = await api('/api/libraries');
    state.libraries = libs;
    refreshLibraries().catch(() => {});
    fill(panel, 
      h('div.form-row', { style: { justifyContent: 'space-between' } },
        h('p.muted', { style: { margin: 0, flex: '1 1 300px' } }, 'Each library is a set of folders on this server. Movies and TV shows are kept apart so episodes group into seasons. In a photos or 3D models library each folder is an album.'),
        h('div.toolbar', { style: { flex: '0 0 auto' } },
          libs.length ? h('button.btn', { type: 'button', onclick: scanAll }, icon('refresh'), 'Scan all') : null,
          libs.length ? h('button.btn', { type: 'button', onclick: translateAll, title: 'Translate titles in other languages to English, on this computer' }, icon('translate'), 'Translate') : null,
          libs.length ? h('button.btn.primary', { type: 'button', onclick: () => editLibrary(null, draw) }, icon('plus'), 'Add library') : null,
        ),
      ),
      status,
      translateStatus,
      libs.length
        ? h('div.list', libs.map((l) =>
            h('div.list-item',
              h('div', { style: { color: 'var(--dim)' } }, icon(libraryIcon(l.type))),
              h('div.grow',
                h('div', { style: { fontWeight: 600 } }, l.name),
                h('div.paths', l.wholeComputer ? 'This whole computer' : l.paths.join('\n')),
                h('div.muted.small', `${libraryCount(l)}, ${l.lastScanAt ? `last scanned ${new Date(l.lastScanAt * 1000).toLocaleString()}` : 'not scanned yet'}`),
              ),
              h('div.toolbar',
                h('button.btn.small', { type: 'button', 'aria-label': `Scan ${l.name}`, onclick: () => scanOne(l) }, 'Scan'),
                h('button.btn.small', { type: 'button', 'aria-label': `Edit ${l.name}`, onclick: () => editLibrary(l, draw) }, 'Edit'),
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

  await draw();
  poll();
  pollTranslate();
  return { el: panel, cleanup: () => { scanClosed = true; clearTimeout(timer); clearTimeout(translateTimer); } };
}

/** Progress of translating titles. Stays out of the way until a run has happened or was asked for. */
function translationStatus(t, asked) {
  if (!t.running && !t.finishedAt && !asked) return h('div');
  const plural = (n) => `${n} title${n === 1 ? '' : 's'}`;
  return h('div.status',
    t.running
      ? h('div', `Translating titles to English: ${t.done} of ${t.total}`)
      : t.error
        ? null
        : h('div', t.pending
          ? `${plural(t.translated)} in English, ${t.pending} still to translate.`
          : `All titles in other languages are in English (${plural(t.translated)}).`),
    t.running ? h('progress', { max: Math.max(1, t.total), value: t.done }) : null,
    t.error ? h('div.err', t.error) : null,
  );
}

function scanStatus(s) {
  // A finished scan with no libraries left is noise next to "No libraries yet".
  if (!s.running && (!s.finishedAt || !state.libraries.length)) return h('div');
  const errors = s.errors.slice(-5).map(shortScanError);
  return h('div.status',
    s.running
      ? h('div', `Scanning ${s.libraryName ?? ''}: ${s.processed} of ${s.found} files checked`)
      : h('div', `Last scan finished ${new Date(s.finishedAt * 1000).toLocaleTimeString()}: ${s.added} added, ${s.removed} removed`),
    s.running ? h('progress', { max: Math.max(1, s.found), value: s.processed }) : null,
    ...s.roots.filter((root) => root.state === 'offline' || root.state === 'confirmationRequired')
      .map((root) => h('div.err', `${root.root} · ${root.reason}`)),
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
  const type = h('select', { disabled: !!lib },
    h('option', { value: 'movies', selected: lib?.type === 'movies' }, 'Movies'),
    h('option', { value: 'shows', selected: lib?.type === 'shows' }, 'TV shows'),
    h('option', { value: 'photos', selected: lib?.type === 'photos' }, 'Photos'),
    h('option', { value: 'models', selected: lib?.type === 'models' }, '3D models'),
  );
  const paths = h('div.path-list');
  const whole = h('input', { type: 'checkbox', checked: !!lib?.wholeComputer });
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
  const wholeHelp = h('span.muted.small');
  const wholeField = h('div.field', h('label.check', whole, 'Search this whole computer'), wholeHelp);
  const syncKind = () => {
    const gallery = type.value === 'photos' || type.value === 'models';
    wholeField.hidden = !gallery;
    folderField.hidden = gallery && whole.checked;
    wholeHelp.textContent = type.value === 'models'
      ? 'Finds 3D models and Blender files on every drive, leaving out system and program folders and files that only share a model’s extension. The search runs slowly in the background so the computer stays responsive.'
      : 'Finds pictures on every drive, leaving out system and program folders and small images like icons. The search runs slowly in the background so the computer stays responsive.';
    name.placeholder = { photos: 'Photos', models: '3D models', shows: 'TV shows' }[type.value] ?? 'Movies';
  };
  type.addEventListener('change', syncKind);
  whole.addEventListener('change', syncKind);
  syncKind();
  const titleId = uid('library');
  const dialog = h('dialog', { 'aria-labelledby': titleId });
  const form = h('form.form', {
    method: 'dialog',
    async onsubmit(e) {
      e.preventDefault();
      error.textContent = '';
      const body = {
        name: name.value,
        type: type.value,
        paths: [...paths.querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean),
        wholeComputer: (type.value === 'photos' || type.value === 'models') && whole.checked,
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
    h('div.form-row', h('label.field', 'Name', name), h('label.field', 'Contains', type)),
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

async function drivesTab() {
  const rows = h('div');
  const draw = async () => {
    const mounts = await api('/api/fs/mounts');
    fill(rows, mounts.length ? h('div.list', mounts.map((mount) => h('div.list-item',
      icon('drive'), h('div.grow.paths', mount.path),
      h('button.btn.small', { type: 'button', 'aria-label': `Unmount ${mount.path}`, async onclick() {
        const ok = await confirmDialog({
          title: 'Unmount drive?',
          text: 'This removes the saved location from Rubicon. Libraries that use this path will keep using it.',
          confirm: 'Unmount',
        });
        if (!ok) return;
        try {
          await api(`/api/fs/mounts/${mount.id}`, { method: 'DELETE' });
          await draw();
        } catch (err) {
          toast(err.message, 'error');
        }
      } }, 'Unmount'),
    ))) : h('p.muted', 'No drives mounted in Rubicon.'));
  };
  const add = h('button.btn.primary', { type: 'button', async onclick() {
    const mounted = await chooseStorage({
      title: 'Mount a drive', button: 'Mount drive', libraries: state.libraries,
      onChoose: (path) => api('/api/fs/mounts', { method: 'POST', body: { path } }),
    });
    if (!mounted) return;
    try { await draw(); }
    catch (err) { toast(err.message, 'error'); }
  } }, icon('plus'), 'Mount drive');
  await draw();
  return { el: h('div.panel',
    h('div.form-row', h('p.muted', 'Mount a drive or folder accessible to the server to use it in file search and library setup.'),
      h('div.toolbar', { style: { flex: '0 0 auto' } }, add)),
    rows,
  ) };
}

// ---------- Devices ----------
async function devicesTab() {
  const panel = h('div.panel');
  const local = state.me.local;

  const draw = async () => {
    const devices = await api('/api/devices');
    fill(panel,
      h('div.form-row', { style: { justifyContent: 'space-between' } },
        h('p.muted', { style: { margin: 0, flex: '1 1 300px' } }, local
          ? 'Pair another computer with a browser link, or use the QR code or pairing code on any device. Devices stay paired until you remove them here.'
          : 'Devices that can watch on this server. They stay paired until removed. New devices are paired from the computer running it.'),
        local
          ? h('div.toolbar', { style: { flex: '0 0 auto' } },
              h('button.btn.primary', { type: 'button', onclick: () => openPairDialog(draw) }, icon('qr'), 'Pair a device'))
          : null,
      ),
      devices.length
        ? h('div.list', devices.map((d) =>
            h('div.list-item',
              h('div', { style: { color: 'var(--dim)' } }, icon(/iPhone|iPad|Android/.test(d.name) ? 'phone' : 'laptop')),
              h('div.grow',
                h('div', { style: { fontWeight: 600 } }, d.name, d.current ? h('span.tag', 'This device') : null),
                h('div.muted.small', `Paired ${new Date(d.pairedAt * 1000).toLocaleDateString()}, last used ${ago(d.lastSeen)}`),
              ),
              h('div.toolbar',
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
      thisDevice(),
    );
  };

  // Kept in this browser, not on the server: each device chooses for itself.
  const thisDevice = () => {
    const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;
    const savedSplash = store.get('splash', null);
    const splashOn = savedSplash !== null ? Boolean(savedSplash) : !(touch && store.get('mobileSplashSeen', false));
    return h('section', { style: { display: 'grid', gap: '8px' } },
      h('h2', 'On this device'),
      h('label.check',
        h('input', {
          type: 'checkbox',
          checked: store.get('autoplay', true),
          onchange: (e) => store.set('autoplay', e.target.checked),
        }),
        'Autoplay next video'),
      h('p.muted.small', { style: { margin: 0 } }, 'Automatically play the next episode or video when the current one finishes.'),
      h('label.check',
        h('input', {
          type: 'checkbox',
          checked: splashOn,
          onchange: (e) => {
            store.set('splash', e.target.checked);
            if (touch) store.set('mobileSplashSeen', !e.target.checked);
          },
        }),
        'Show the privacy screen when Rubicon opens'),
      h('p.muted.small', { style: { margin: 0 } }, 'Nothing from your library appears until you choose to go in, even in a tab the browser reopens on its own.'),
      touch ? homeShortcutHelp() : null,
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

// ---------- Server ----------
function softwareUpdates(initial, installedCommit) {
  const working = new Set(['checking', 'waiting', 'installing', 'restarting']);
  let status = initial;
  let timer;
  let request;
  let closed = false;
  const version = h('p.muted.small');
  const details = h('p.muted.small', { role: 'status' });
  const checked = h('p.muted.small');
  const error = h('p.error-text', { role: 'alert', hidden: true });
  const refresh = h('button.btn', { type: 'button', hidden: true, onclick: () => location.reload() }, 'Reload Rubicon');
  const automatic = h('input', { type: 'checkbox', onchange: () => change('PUT', '/api/updates', { automatic: automatic.checked }) });
  const check = h('button.btn', { type: 'button', onclick: () => change('POST', '/api/updates/check') }, 'Check and install updates');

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
    version.hidden = !commit;
    version.textContent = commit ? `Running version ${commit.slice(0, 7)}` : '';
    details.textContent = updated ? `Rubicon updated to ${status.commit.slice(0, 7)}. Reload to use the latest interface.`
      : status.available ? messages[status.phase] : 'Updates are unavailable for this server launch.';
    checked.hidden = !status.checkedAt || updated;
    checked.textContent = status.checkedAt ? `Last checked ${new Date(status.checkedAt).toLocaleString()}` : '';
    automatic.checked = status.automatic;
    automatic.disabled = !status.available;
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
    automatic.disabled = check.disabled = true;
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
    el: h('section.form',
      h('h2', 'Software updates'),
      version,
      details, checked, error,
      status.available ? [
        h('label.check', automatic, 'Install updates automatically'),
        h('div.toolbar', check, refresh),
      ] : null,
    ),
    cleanup() {
      closed = true;
      clearTimeout(timer);
      request?.abort();
    },
  };
}

function subtitleAppearanceSection() {
  const settings = { size: 100, background: 72, lift: 0, ...store.get('textStyle', {}) };
  const saved = h('span.muted.small', { role: 'status' });
  const slider = (label, key, min, max, step, unit) => {
    const out = h('output', settings[key] + unit);
    const input = h('input', {
      type: 'range', min, max, step, value: settings[key], 'aria-label': label,
      oninput() {
        settings[key] = input.valueAsNumber;
        out.textContent = settings[key] + unit;
        store.set('textStyle', settings);
        saved.textContent = 'Saved on this device';
      },
    });
    return h('label.field', h('span', label, ' ', out), input);
  };
  return h('section.form',
    h('h2', 'Subtitle appearance on this device'),
    h('div.form-row',
      slider('Size', 'size', 75, 175, 5, '%'),
      slider('Background opacity', 'background', 0, 100, 1, '%'),
      slider('Raise by', 'lift', 0, 40, 1, '%'),
    ),
    saved,
  );
}

function captionSetup(initial, config, local) {
  let status = initial ?? { phase: 'idle', enabled: Boolean(config.autoCaptions && config.captionModelPath), message: null, whisperPath: config.whisperPath, captionModelPath: config.captionModelPath };
  let timer;
  const request = new AbortController();
  const { signal } = request;
  const whisper = h('input', { type: 'text', value: config.whisperPath, placeholder: 'whisper-cli', disabled: !local });
  const model = h('input', { type: 'text', value: config.captionModelPath, placeholder: 'Path to ggml-base.bin', disabled: !local });
  const detail = h('p.muted.small', { role: 'status' });
  const toggleBtn = h('button.btn.primary', { type: 'button', onclick: toggle }, 'Enable automatic captions');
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
    if (local && status?.phase === 'ready') {
      whisper.value = savedWhisper = status.whisperPath;
      model.value = savedModel = status.captionModelPath;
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
  return {
    el: h('section.form',
      h('h2', 'Automatic movie captions'),
      h('p.muted', 'Rubicon generates English captions for movie dialogue on the server computer.'),
      h('div', toggleBtn),
      detail,
      subtitleAppearanceSection(),
      local ? h('details.advanced',
        h('summary', 'Advanced caption settings'),
        h('p.muted.small', 'Use a custom whisper.cpp executable or GGML model path on this computer.'),
        h('div.form-row', h('label.field', 'Whisper executable', whisper), h('label.field', 'Model file', model)),
      ) : h('p.muted.small', 'Custom whisper.cpp executable and model file paths can only be changed on the computer running Rubicon.'),
    ),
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

async function serverTab(tab) {
  const [s, update] = await Promise.all([api('/api/settings'), api('/api/updates')]);
  const updates = tab === 'server' ? softwareUpdates(update, s.commit) : null;
  const c = s.config;
  const programs = s.canChangePrograms;
  const captions = tab !== 'captions' ? null : captionSetup(await api('/api/captions/setup').catch(() => null), c, programs);
  const ffmpegPath = h('input', { type: 'text', value: c.ffmpegPath, placeholder: s.ffmpegResolved.ffmpeg, disabled: !programs });
  const ffprobePath = h('input', { type: 'text', value: c.ffprobePath, placeholder: s.ffmpegResolved.ffprobe, disabled: !programs });
  const blenderPath = h('input', { type: 'text', value: c.blenderPath, placeholder: 'blender', disabled: !programs });
  const hw = h('select', s.hwAccelOptions.map((o) => h('option', { value: o, selected: o === c.hwAccel }, HW_LABELS[o] ?? o)));
  const vaapi = h('input', { type: 'text', value: c.vaapiDevice });
  const maxT = h('input', { type: 'number', min: 1, max: 64, value: c.maxTranscodes });
  const interval = h('input', { type: 'number', min: 0, max: 7 * 24 * 60, value: c.scanIntervalMinutes });
  const upscaleAvail = !!s.upscale?.available;
  const upscale = h('input', { type: 'checkbox', checked: c.upscale, disabled: !upscaleAvail });
  const english = h('input', { type: 'checkbox', checked: c.translateTitles });
  const ollamaUrl = h('input', { type: 'url', value: c.ollamaUrl, placeholder: 'http://127.0.0.1:11434/v1', disabled: !programs });
  const modelListId = uid('local-models');
  const modelList = h('datalist', { id: modelListId });
  const translateModel = h('input', { type: 'text', value: c.translateModel, list: modelListId, disabled: !programs });
  const modelStatus = h('p.muted.small', { role: 'status', style: { margin: 0 } });
  const detectModels = async (announceEmpty = false) => {
    try {
      const q = programs && ollamaUrl.value.trim() ? `?url=${encodeURIComponent(ollamaUrl.value.trim())}` : '';
      const { models } = await api(`/api/translate/models${q}`);
      fill(modelList, models.map((m) => h('option', { value: m })));
      if (models.length) {
        modelStatus.textContent = `Detected ${models.length} local model${models.length === 1 ? '' : 's'}: ${models.slice(0, 5).join(', ')}${models.length > 5 ? '…' : ''}`;
      } else if (announceEmpty) {
        modelStatus.textContent = 'No local models detected. Make sure Ollama or your local OpenAI-compatible server is running.';
      }
    } catch (err) {
      if (announceEmpty) modelStatus.textContent = err.message;
    }
  };
  if (tab === 'language') void detectModels(false);
  const organizeShows = h('input', { type: 'checkbox', checked: c.organizeShows });
  const error = h('p.error-text', { role: 'alert' });
  const dirty = h('span.muted.small', { role: 'status' });
  const vaapiRow = h('label.field', 'VAAPI device', vaapi);
  const syncVaapi = () => (vaapiRow.hidden = hw.value !== 'vaapi');
  hw.addEventListener('change', syncVaapi);
  syncVaapi();

  const el = h('div.panel',
    tab === 'server' && h('section', { style: { display: 'grid', gap: '12px' } },
      h('h2', 'Status'),
      h('dl.kv',
        h('dt', 'ffmpeg'), h('dd', s.versions.ffmpeg ? h('span.ok', s.versions.ffmpeg) : h('span.bad', `Not found at “${s.ffmpegResolved.ffmpeg}”`)),
        h('dt', 'ffprobe'), h('dd', s.versions.ffprobe ? h('span.ok', s.versions.ffprobe) : h('span.bad', `Not found at “${s.ffmpegResolved.ffprobe}”`)),
        h('dt', 'Converting with'), h('dd', s.hwAccelActive === c.hwAccel
          ? h('span.ok', HW_LABELS[s.hwAccelActive] ?? s.hwAccelActive)
          : h('span.bad', `${HW_LABELS[s.hwAccelActive] ?? s.hwAccelActive}: ${HW_LABELS[c.hwAccel] ?? c.hwAccel} is not available on this computer`)),
        h('dt', 'Upscaling'), h('dd', upscaleAvail
          ? h('span.ok', 'Available')
          : h('span.bad', `Not available: ${s.upscale?.reason ?? 'unavailable'}`)),
        h('dt', 'Streams converting now'), h('dd', `${s.activeTranscodes} of ${c.maxTranscodes}`),
        h('dt', 'Platform'), h('dd', `${s.platform}, Node ${s.node}`),
        h('dt', 'Data folder'), h('dd', s.dataDir),
        h('dt', 'Address'), h('dd', `${c.host}:${c.port} (change in ${s.configFile}, then restart)`),
      ),
    ),
    updates?.el,
    h('form.form', {
      oninput() { dirty.textContent = 'Unsaved changes'; },
      oninvalid(e) { error.textContent = e.target.validationMessage; },
      async onsubmit(e) {
        e.preventDefault();
        error.textContent = '';
        try {
          await api('/api/settings', {
            method: 'PUT',
            body: tab === 'playback' ? {
              hwAccel: hw.value, vaapiDevice: vaapi.value.trim(),
              maxTranscodes: Number(maxT.value), upscale: upscale.checked,
            } : tab === 'language' ? {
              translateTitles: english.checked,
              ...(programs ? { ollamaUrl: ollamaUrl.value.trim(), translateModel: translateModel.value.trim() } : {}),
            } : tab === 'captions' ? captions.settings() : {
              scanIntervalMinutes: Number(interval.value),
              organizeShows: organizeShows.checked,
              ...(programs ? { ffmpegPath: ffmpegPath.value.trim(), ffprobePath: ffprobePath.value.trim(), blenderPath: blenderPath.value.trim() } : {}),
            },
          });
          toast('Server settings saved');
          dirty.textContent = 'Saved';
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        } catch (err) { error.textContent = err.message; }
      },
    },
      tab === 'playback' ? [h('h2', 'Conversion'),
      h('p.muted', { style: { margin: 0 } }, 'Videos the browser cannot play as they are get converted on the fly. A graphics card makes this much lighter on the processor. NVIDIA is used by default; when the chosen graphics card is not available, Rubicon converts with the processor instead.'),
      h('div.form-row', h('label.field', 'Convert with', hw), vaapiRow),
      h('div.form-row', h('label.field', 'Most streams converting at once', maxT)),
      h('label.check', upscale, upscaleAvail
        ? 'Upscale videos below 1080p'
        : `Upscale videos below 1080p (${s.upscale?.reason ?? 'unavailable'})`),
      ] : tab === 'server' ? [
      h('label.field', 'Rescan libraries every (minutes, 0 = never)', interval),
      h('details.advanced', h('summary', 'Advanced program settings'),
      h('p.muted', { style: { margin: 0 } }, programs
        ? 'Leave empty to use the copy in the app’s bin folder or the one on PATH. Blender, if installed, opens .blend files in the 3D viewer.'
        : 'These can only be changed on the computer running Rubicon.'),
      h('div.form-row', h('label.field', 'ffmpeg', ffmpegPath), h('label.field', 'ffprobe', ffprobePath)),
      h('div.form-row', h('label.field', 'Blender', blenderPath))),
      h('h2', 'Show folders'),
      h('label.check', organizeShows, 'Move loose episodes and their subtitle files into show subfolders during scans'),
      ] : tab === 'language' ? [
      h('h2', 'English titles'),
      h('p.muted', { style: { margin: 0 } }, 'Titles in other scripts, such as Japanese, Chinese, Korean or Cyrillic, are translated once by a local model on this computer (Ollama or an OpenAI-compatible /v1 server) and saved, so nothing leaves it. Run: ollama pull ' + c.translateModel),
      h('label.check', english, 'Show titles in English'),
      h('div.form-row',
        h('label.field', 'Local endpoint (Ollama or /v1)', ollamaUrl),
        h('label.field', 'Translation model', translateModel, modelList),
        programs ? h('button.btn', { type: 'button', style: { flex: '0 0 auto' }, onclick: () => detectModels(true) }, 'Detect models') : null,
      ),
      modelStatus,
      !programs ? h('p.muted.small', { style: { margin: 0 } }, 'Local endpoint and model settings can only be changed on the computer running Rubicon.') : null,
      ] : captions.el,
      error,
      tab !== 'captions' || programs ? h('div.actions', h('button.btn.primary', { type: 'submit' }, 'Save settings'), dirty) : null,
    ),
  );
  return { el, cleanup() { updates?.cleanup(); captions?.cleanup(); } };
}

const HW_LABELS = {
  none: 'Processor (works everywhere)',
  nvenc: 'NVIDIA graphics (NVENC)',
  qsv: 'Intel graphics (Quick Sync)',
  vaapi: 'VAAPI (Linux, Intel or AMD)',
  amf: 'AMD graphics (AMF, Windows)',
  videotoolbox: 'Apple VideoToolbox (macOS)',
};
