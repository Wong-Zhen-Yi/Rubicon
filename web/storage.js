import { api, fill, h, icon, uid } from './lib.js';

/** Browse and search server storage from both the Search page and library setup. */
export function storageBrowser({ libraries = [], startPath = '', selecting = false, onFolder = () => {} } = {}) {
  let current = '';
  let request;
  const where = h('div.picker-path', { tabindex: -1 }, 'Server locations');
  const status = h('p.storage-status.muted.small', { role: 'status' });
  const error = h('p.error-text', { role: 'alert', hidden: true });
  const list = h('div.picker-list');
  const pathBox = h('input', { type: 'text', required: true, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Server folder path', placeholder: 'Server folder path' });
  const query = h('input', { type: 'search', required: true, maxLength: 200, enterKeyHint: 'search', placeholder: 'File or folder name', 'aria-label': 'Search this folder and subfolders' });
  const kind = h('select', { 'aria-label': 'Result type' },
    h('option', { value: 'all' }, 'Files and folders'),
    h('option', { value: 'file' }, 'Files'),
    h('option', { value: 'folder' }, 'Folders'),
  );
  const search = h('form.storage-form', { hidden: true, onsubmit(event) {
    event.preventDefault();
    find();
  } }, query, kind, h('button.btn', { type: 'submit' }, icon('search'), 'Search'));
  const up = h('button.btn', { type: 'button', hidden: true }, icon('up'), 'Up');
  const back = h('button.btn', { type: 'button', hidden: true, onclick: () => open(current, true) }, 'Back to folder');
  const message = (text) => h('p.picker-empty.muted.small', text);

  const entry = (name, detail, glyph, action, label) => {
    const content = [icon(glyph), h('span.storage-entry-name', name, detail ? h('span.muted.small', detail) : null)];
    return action
      ? h('button', { type: 'button', onclick: action, 'aria-label': label }, content)
      : h('div.storage-file', content);
  };

  function begin(label) {
    request?.abort();
    request = new AbortController();
    error.hidden = true;
    status.textContent = label;
    list.setAttribute('aria-busy', 'true');
    return request.signal;
  }

  async function load(url, label, render) {
    const signal = begin(label);
    try {
      const data = await api(url, { signal });
      if (!signal.aborted) {
        status.textContent = '';
        render(data);
      }
    } catch (err) {
      if (!signal.aborted) {
        status.textContent = '';
        error.textContent = err.message;
        error.hidden = false;
      }
    } finally {
      if (!signal.aborted) list.removeAttribute('aria-busy');
    }
  }

  function locations(focus = false) {
    current = '';
    onFolder('');
    search.hidden = up.hidden = back.hidden = true;
    where.textContent = 'Server locations';
    fill(list);
    if (focus) where.focus({ preventScroll: true });
    return load('/api/fs/locations', 'Loading locations…', async (data) => {
      pathBox.placeholder = data.platform === 'win32' ? 'D:\\Media or \\\\NAS\\Media' : '/mnt/media';
      const mountedPaths = new Set(data.mounts.map((mount) => mount.path));
      const libraryRows = libraries.flatMap((lib) => lib.paths.filter((p) => !mountedPaths.has(p))
        .map((p) => entry(lib.name, p, 'folder', () => open(p, true))));
      let remoteRows = [];
      if (!selecting) {
        const tsResp = await api('/api/tailscale/drives?auto=1').catch(() => ({ drives: [] }));
        remoteRows = (tsResp?.drives ?? []).filter((d) => d.online).map((d) =>
          entry(`${d.peerName} · ${d.name}`, `Tailscale (${d.peerIp}) · ${d.path}`, 'drive', () => openRemote(d, d.path, true)),
        );
      }
      fill(list,
        data.mounts.map(({ path }) => entry(path, 'Mounted drive', 'drive', () => open(path, true))),
        libraryRows,
        data.roots.filter((root) => !mountedPaths.has(root.path))
          .map((root) => entry(root.name, '', 'drive', () => open(root.path, true))),
        remoteRows,
        !data.mounts.length && !libraryRows.length && !data.roots.length && !remoteRows.length ? message('Enter a server folder path to open it.') : null,
      );
    });
  }

  function openRemote(drive, folder, focus = false) {
    current = '';
    onFolder('');
    search.hidden = back.hidden = true;
    where.textContent = `${drive.peerName} (${drive.peerIp}) · ${folder}`;
    fill(list);
    if (focus) where.focus({ preventScroll: true });
    return load(
      `/api/tailscale/peers/${encodeURIComponent(drive.peerId)}/fs?${new URLSearchParams({ path: folder, files: '1' })}`,
      `Opening ${drive.peerName}…`,
      (data) => {
        if (data.skipped) status.textContent = 'Some entries could not be read.';
        where.textContent = `${drive.peerName} · ${data.path || folder}`;
        up.hidden = data.parent === null || data.parent === undefined;
        up.onclick = () => openRemote(drive, data.parent, true);
        const folders = (data.dirs || []).map((item) => entry(item.name, '', 'folder', () => openRemote(drive, item.path, true)));
        const files = (data.files || []).map((item) => entry(item.name, '', 'file'));
        fill(list, folders, files, !folders.length && !files.length ? message('This folder is empty.') : null);
      },
    );
  }

  function open(folder, focus = false) {
    if (!folder) return locations(focus);
    current = '';
    pathBox.value = folder;
    onFolder('');
    search.hidden = up.hidden = back.hidden = true;
    where.textContent = folder;
    fill(list);
    if (focus) where.focus({ preventScroll: true });
    return load(`/api/fs?${new URLSearchParams({ path: folder, files: selecting ? '0' : '1' })}`, 'Opening folder…', (data) => {
      if (data.skipped) status.textContent = 'Some entries could not be read.';
      current = data.path;
      where.textContent = current;
      pathBox.value = current;
      query.value = '';
      search.hidden = false;
      back.hidden = true;
      up.hidden = data.parent === null;
      up.onclick = () => open(data.parent, true);
      const folders = data.dirs.map((item) => entry(item.name, '', 'folder', () => open(item.path, true)));
      const files = (data.files ?? []).map((item) => entry(item.name, '', 'file'));
      fill(list, folders, files, !folders.length && !files.length ? message(selecting ? 'No folders here.' : 'This folder is empty.') : null);
      onFolder(current);
    });
  }

  function find() {
    if (!current || !query.value.trim()) return;
    const params = new URLSearchParams({ path: current, q: query.value, kind: kind.value });
    load(`/api/fs/search?${params}`, 'Searching…', (data) => {
      back.hidden = false;
      const count = data.matches.length;
      status.textContent = [
        count === 1 ? '1 match.' : `${count} matches.`,
        data.limited ? 'Search limit reached. Try a smaller folder or a more specific name.' : '',
        data.skipped ? 'Some entries could not be read.' : '',
      ].filter(Boolean).join(' ');
      fill(list, data.matches.map((result) => entry(result.name, result.relative,
        result.kind === 'folder' ? 'folder' : 'file', () => open(result.kind === 'folder' ? result.path : result.parent, true),
        result.kind === 'file' ? `Open containing folder for ${result.relative}` : `Open ${result.relative}`)));
    });
  }

  const el = h('div.picker',
    h('form.storage-form', { onsubmit(event) { event.preventDefault(); open(pathBox.value.trim(), true); } },
      pathBox, h('button.btn', { type: 'submit' }, icon('folder'), 'Open path')),
    h('div.storage-nav', h('button.btn', { type: 'button', autofocus: selecting, onclick: () => locations(true) }, icon('server'), 'Locations'), up, back),
    where, search, status, error, list,
  );
  void open(startPath.trim());
  return { el, cleanup: () => request?.abort() };
}

export function chooseStorage({ title, button, libraries, startPath, onChoose = (path) => path }) {
  return new Promise((resolve) => {
    const titleId = uid('picker');
    const dialog = h('dialog.storage-dialog', { 'aria-labelledby': titleId });
    const issue = h('p.error-text', { role: 'alert', hidden: true });
    const dismiss = h('button.btn.ghost', { type: 'button', onclick: () => dialog.close() }, 'Cancel');
    let current = '';
    let result = null;
    let saving = false;
    const choose = h('button.btn.primary', { type: 'button', disabled: true, async onclick() {
      if (!current || saving) return;
      saving = choose.disabled = dismiss.disabled = true;
      browser.el.inert = true;
      issue.hidden = true;
      try {
        result = await onChoose(current);
        dialog.close();
      } catch (err) {
        issue.textContent = err.message;
        issue.hidden = false;
      } finally {
        saving = dismiss.disabled = false;
        browser.el.inert = false;
        choose.disabled = !current;
      }
    } }, button);
    const browser = storageBrowser({ libraries, startPath, selecting: true, onFolder(folder) {
      current = folder;
      choose.disabled = !folder || saving;
      issue.hidden = true;
    } });
    dialog.append(h('div.picker', h('h1', { id: titleId }, title), browser.el, issue, h('div.dialog-actions', dismiss, choose)));
    dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      browser.cleanup();
      dialog.remove();
      resolve(result);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}
