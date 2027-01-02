import { openPlayer } from './player.js';

const main = document.querySelector('#main');
const nav = document.querySelector('#nav');
const actions = document.querySelector('#actions');
const pairButton = document.querySelector('#pair');
const settingsButton = document.querySelector('#settings');
const lockButton = document.querySelector('#lock');
const dialog = document.querySelector('#dialog');
const dialogTitle = document.querySelector('#dialog-title');
const dialogBody = document.querySelector('#dialog-body');
const closeButton = document.querySelector('#close');
const coverTemplate = document.querySelector('#cover');

let viewer;
let kind = '';
let browseVersion = 0;
let modalVersion = 0;
let libraryContent;
let searchInput;
let player;
let searchTimer;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(label, action, className) {
  const element = node('button', label, className);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function status(message = '') {
  const element = node('p', message);
  element.setAttribute('role', 'status');
  return element;
}

async function request(path, options = {}) {
  const { body, ...init } = options;
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const error = new Error(data?.error || 'Rubicon could not complete this request.');
    error.code = data?.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

function report(element, error) {
  element.textContent = error.message;
  element.classList.add('notice');
}

function form(fields, submit, action) {
  const element = node('form');
  const save = node('button', submit, 'primary');
  save.type = 'submit';
  const message = status();
  element.append(...fields, save, message);
  element.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    message.classList.remove('notice');
    message.textContent = '';
    try {
      await action(new FormData(element), message, element);
    } catch (error) {
      report(message, error);
    } finally {
      save.disabled = false;
    }
  });
  return element;
}

function field(label, name, options = {}) {
  const wrap = node('label', label);
  const { values, ...properties } = options;
  const input = node(values ? 'select' : 'input');
  input.name = name;
  Object.assign(input, properties);
  if (values) for (const [value, title] of values) input.add(new Option(title, value));
  wrap.append(input);
  return wrap;
}

function pinField() {
  return field('Six-digit PIN', 'pin', {
    type: 'password', inputMode: 'numeric', autocomplete: 'off', maxLength: 6, pattern: '[0-9]{6}', required: true,
  });
}

function show(title, children, wide = false) {
  player?.();
  player = null;
  modalVersion++;
  dialogTitle.textContent = title;
  dialogBody.replaceChildren(...children);
  dialog.classList.toggle('wide', wide);
  if (!dialog.open) dialog.showModal();
  return modalVersion;
}

closeButton.addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  player?.();
  player = null;
  modalVersion++;
  dialogBody.replaceChildren();
  if (viewer?.paired) {
    void loadBrowse();
    void refreshLock();
  }
});

function art(item, css = '', series = false) {
  const cover = node('span', '', 'cover ' + css);
  const image = coverTemplate.content.firstElementChild.cloneNode();
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = '/api/items/' + item.id + '/art' + (series ? '?scope=series' : '');
  cover.append(image);
  return cover;
}

function episodeNumber(item) {
  if (item.kind === 'movie') return '';
  if (item.episode === null) return 'Season ' + item.season;
  return 'S' + String(item.season).padStart(2, '0') + ' E' + String(item.episode).padStart(2, '0');
}

function tile(item, resume) {
  const isShow = !resume && item.series !== null;
  const title = isShow ? item.show : item.title;
  const subtitle = resume && item.show
    ? [item.show, episodeNumber(item)].filter(Boolean).join(' · ')
    : [item.year, !isShow && item.watched ? 'Watched' : ''].filter(Boolean).join(' · ');
  const card = button('', () => isShow ? void showSeries(item) : void showItem(item), 'card');
  const cover = art(item, '', isShow);
  if (resume && item.duration > 0) {
    const watched = node('progress');
    watched.max = item.duration;
    watched.value = item.position;
    watched.setAttribute('aria-label', 'Playback progress');
    cover.append(watched);
  }
  card.append(cover, node('strong', title));
  if (subtitle) card.append(node('small', subtitle));
  return card;
}

function shelf(title, items, resume = false) {
  const section = node('section', '', 'shelf');
  const grid = node('div', '', 'grid');
  for (const item of items) grid.append(tile(item, resume));
  if (title) section.append(node('h2', title));
  section.append(grid);
  return { section, grid };
}

function empty(title, description, action) {
  const box = node('section', '', 'empty');
  box.append(node('h2', title), node('p', description));
  if (action) box.append(action);
  return box;
}

function renderLibrary() {
  nav.hidden = false;
  actions.hidden = false;
  settingsButton.hidden = !viewer.local;
  pairButton.hidden = !viewer.local;
  for (const target of nav.querySelectorAll('button')) {
    if (target.dataset.kind === kind) target.setAttribute('aria-current', 'page');
    else target.removeAttribute('aria-current');
  }
  const header = node('header', '', 'page-head');
  const title = kind === 'movie' ? 'Movies' : kind === 'tv' ? 'TV shows' : 'Your library';
  searchInput = node('input');
  searchInput.type = 'search';
  searchInput.placeholder = 'Search movies and TV';
  searchInput.setAttribute('aria-label', searchInput.placeholder);
  searchInput.addEventListener('input', () => {
    browseVersion++;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void loadBrowse(); }, 180);
  });
  header.append(node('h1', title), searchInput);
  libraryContent = node('div');
  main.replaceChildren(header, libraryContent);
  main.setAttribute('aria-busy', 'false');
  void loadBrowse();
  void refreshLock();
}

function browseUrl(offset) {
  const query = new URLSearchParams({ kind, q: searchInput.value.trim(), offset: String(offset) });
  return '/api/browse?' + query;
}

async function loadBrowse() {
  if (!libraryContent) return;
  const version = ++browseVersion;
  const target = libraryContent;
  if (!target.childNodes.length) target.append(status('Loading your library…'));
  try {
    const data = await request(browseUrl(0));
    if (version !== browseVersion) return;
    if (!data.items.length && !data.resume.length) {
      const query = searchInput.value.trim();
      const message = query ? empty('No results', 'Try a different title or year.') : empty(
        'Nothing to watch yet',
        viewer.local ? 'Add a movie or TV folder and scan it to put titles here.' : 'Ask the server owner to add a movie or TV folder.',
        viewer.local ? button('Add a library', () => void showSettings(), 'primary') : null,
      );
      target.replaceChildren(message);
      return;
    }
    const children = [];
    if (data.resume.length) children.push(shelf('Continue watching', data.resume, true).section);
    const result = shelf(!kind && !searchInput.value.trim() ? 'All titles' : '', data.items);
    children.push(result.section);
    if (data.more) {
      let offset = data.items.length;
      const more = button('Show more', async () => {
        more.disabled = true;
        try {
          const page = await request(browseUrl(offset));
          if (version !== browseVersion) return;
          for (const item of page.items) result.grid.append(tile(item, false));
          offset += page.items.length;
          if (!page.more) more.remove();
        } catch (error) {
          if (version === browseVersion) more.after(status(error.message));
        } finally {
          more.disabled = false;
        }
      }, 'more');
      result.section.append(more);
    }
    target.replaceChildren(...children);
  } catch (error) {
    if (version === browseVersion) target.replaceChildren(status(error.message));
  }
}

nav.addEventListener('click', (event) => {
  const target = event.target.closest('[data-kind]');
  if (!target || target.dataset.kind === kind) return;
  clearTimeout(searchTimer);
  kind = target.dataset.kind;
  renderLibrary();
  target.focus();
});

async function showSeries(item) {
  const loading = status('Loading episodes…');
  const version = show(item.show, [loading]);
  try {
    const { title, year, episodes } = await request('/api/series/' + item.series);
    if (version !== modalVersion) return;
    const sections = new Map();
    const back = () => showSeries(item);
    const continueWith = (i) => episodes[i] ? () => play(episodes[i], continueWith(i + 1)) : undefined;
    episodes.forEach((episode, i) => {
      if (!sections.has(episode.season)) sections.set(episode.season, node('ul', '', 'lines'));
      const li = node('li');
      const open = button('', () => void showItem(episode, continueWith(i + 1), back), 'episode');
      const progress = episode.watched ? 'Watched' : episode.position >= 2 ? 'Resume' : '';
      open.append(node('span', [episodeNumber(episode), episode.title].filter(Boolean).join(' · ')), node('small', progress));
      li.append(open);
      sections.get(episode.season).append(li);
    });
    const list = node('div', '', 'stack');
    for (const [season, items] of sections) {
      const section = node('section', '', 'dialog-section');
      section.append(node('h3', season === 0 ? 'Specials' : 'Season ' + season), items);
      list.append(section);
    }
    show(title, [art(episodes[0], 'detail-cover', true), node('p', year ? String(year) : ''), list]);
  } catch (error) {
    if (version === modalVersion) report(loading, error);
  }
}

async function showItem(item, next, back) {
  const loading = status('Loading title…');
  const version = show(item.title, [loading]);
  try {
    const updated = await request('/api/items/' + item.id);
    if (version !== modalVersion) return;
    const desc = [updated.show, episodeNumber(updated), updated.year].filter(Boolean).join(' · ');
    const row = node('div', '', 'row');
    row.append(button(updated.position >= 2 && !updated.watched ? 'Resume' : 'Play', () => play(updated, next), 'primary'));
    row.append(button(updated.watched ? 'Mark unwatched' : 'Mark watched', async () => {
      try {
        await request('/api/items/' + updated.id + '/watched', { method: 'PUT', body: { watched: !updated.watched } });
        await showItem(updated, next, back);
      } catch (error) {
        row.after(status(error.message));
      }
    }));
    if (back) row.append(button('All episodes', back));
    if (viewer.local) row.append(button('Lock folder', () => lockFolder({ item: updated.id }, () => showItem(updated, next, back))));
    show(updated.title, [art(updated, 'detail-cover'), ...(desc ? [node('p', desc)] : []), row]);
  } catch (error) {
    if (version === modalVersion) report(loading, error);
  }
}

function play(item, next) {
  show(item.title, [], true);
  player = openPlayer(dialogBody, item, request, { next });
}

function lockFolder(target, back) {
  show('Lock folder', [
    node('p', 'Hide this folder on every device. Open it again with the PIN you set here.'),
    form([pinField()], 'Lock folder', async (data) => {
      await request('/api/lock/folders', { method: 'POST', body: { ...target, pin: data.get('pin') } });
      dialog.close();
    }),
    button('Back', back),
  ]);
}

async function refreshLock() {
  try {
    const state = await request('/api/lock');
    lockButton.hidden = !state.hidden && !state.unlocked.length;
    lockButton.textContent = state.unlocked.length ? 'Folder locks' : 'Unlock folders';
  } catch {
    lockButton.hidden = true;
  }
}

lockButton.addEventListener('click', async () => {
  const loading = status('Loading folder locks…');
  const version = show('Folder locks', [loading]);
  try {
    const state = await request('/api/lock');
    if (version !== modalVersion) return;
    const children = [];
    if (state.hidden) children.push(form([pinField()], 'Unlock folders', async (data) => {
      await request('/api/lock/unlock', { method: 'POST', body: { pin: data.get('pin') } });
      dialog.close();
    }));
    if (state.unlocked.length) {
      const list = node('ul', '', 'lines');
      for (const folder of state.unlocked) {
        const li = node('li', '', 'line-head');
        li.append(node('span', folder.name));
        if (viewer.local) li.append(button('Remove lock', async () => {
          try {
            await request('/api/lock/folders/' + folder.id, { method: 'DELETE' });
            dialog.close();
          } catch (error) { li.append(status(error.message)); }
        }));
        list.append(li);
      }
      const relock = button('Lock again', async () => {
        try {
          await request('/api/lock/lock', { method: 'POST' });
          dialog.close();
        } catch (error) { relock.after(status(error.message)); }
      });
      children.push(list, relock);
    }
    show('Folder locks', children.length ? children : [status('No folder locks.')]);
  } catch (error) {
    if (version === modalVersion) report(loading, error);
  }
});

async function scan(id, allowEmpty = false) {
  try {
    await request('/api/libraries/' + id + '/scan', { method: 'POST', body: { allowEmpty } });
  } catch (error) {
    if (error.code === 'SCAN_EMPTY' && window.confirm('No videos were found. Clear the catalog for this folder?')) {
      await scan(id, true);
      return;
    }
    throw error;
  }
}

async function showSettings() {
  const loading = status('Loading settings…');
  const version = show('Settings', [loading]);
  try {
    const [{ libraries }, { devices }] = await Promise.all([request('/api/libraries'), request('/api/devices')]);
    if (version !== modalVersion) return;
    const settings = node('div', '', 'stack');
    const librarySection = node('section');
    const list = node('ul', '', 'lines');
    librarySection.append(node('h3', 'Libraries'), list);
    for (const library of libraries) {
      const li = node('li');
      const row = node('div', '', 'line-head');
      const controls = node('div', '', 'row');
      const message = status();
      const refresh = button('Scan', async () => {
        refresh.disabled = true;
        message.classList.remove('notice');
        message.textContent = 'Scanning…';
        try {
          await scan(library.id);
          message.textContent = 'Scan complete.';
          void loadBrowse();
        } catch (error) {
          report(message, error);
        } finally {
          refresh.disabled = false;
        }
      });
      controls.append(refresh, button('Lock', () => lockFolder({ library: library.id }, showSettings)), button('Remove', async () => {
        if (!window.confirm('Remove this library from Rubicon? Its media files stay on disk.')) return;
        try {
          await request('/api/libraries/' + library.id, { method: 'DELETE' });
          void showSettings();
          void loadBrowse();
        } catch (error) { report(message, error); }
      }));
      row.append(node('strong', library.name), controls);
      li.append(row, node('p', library.root), message);
      list.append(li);
    }
    if (!libraries.length) librarySection.append(node('p', 'Add a folder to build your library.'));
    const addSection = node('section', '', 'dialog-section');
    const root = field('Folder on this computer', 'root', { required: true, maxLength: 4096 });
    const choose = window.rubiconDesktop ? button('Choose folder…', async () => {
      const chosen = await window.rubiconDesktop.chooseFolder().catch(() => null);
      if (chosen) root.querySelector('input').value = chosen;
    }) : null;
    addSection.append(node('h3', 'Add a library'), form([
      field('Library type', 'kind', { values: [['movie', 'Movies'], ['tv', 'TV shows']] }),
      field('Name', 'name', { required: true, maxLength: 100 }),
      root, ...(choose ? [choose] : []),
    ], 'Add and scan', async (data, message, submitted) => {
      const { id } = await request('/api/libraries', { method: 'POST', body: Object.fromEntries(data) });
      submitted.reset();
      message.textContent = 'Scanning…';
      try {
        await scan(id);
      } catch (error) {
        report(message, error);
        const reload = button('Show libraries', () => void showSettings());
        message.after(reload);
        return;
      }
      void showSettings();
      void loadBrowse();
    }));
    const devicesSection = node('section', '', 'dialog-section');
    devicesSection.append(node('h3', 'Paired devices'));
    if (!devices.length) devicesSection.append(node('p', 'No devices have paired yet.'));
    const deviceList = node('ul', '', 'lines');
    for (const device of devices) {
      const li = node('li', '', 'line-head');
      li.append(node('span', device.name), button('Unpair', async () => {
        try {
          await request('/api/devices/' + device.id, { method: 'DELETE' });
          li.remove();
          if (!deviceList.childElementCount) devicesSection.append(node('p', 'No devices have paired yet.'));
        } catch (error) { li.append(status(error.message)); }
      }));
      deviceList.append(li);
    }
    devicesSection.append(deviceList);
    settings.append(librarySection, addSection, devicesSection);
    show('Settings', [settings]);
  } catch (error) {
    if (version === modalVersion) report(loading, error);
  }
}

settingsButton.addEventListener('click', () => void showSettings());

async function showPair() {
  const loading = status('Creating a pairing link…');
  const version = show('Pair a phone', [loading]);
  try {
    const { links } = await request('/api/pair', { method: 'POST' });
    if (version !== modalVersion) return;
    if (!links.length) {
      show('Pair a phone', [status('Connect the server to your home network or Tailscale to create a pairing link.'), button('Try again', showPair)]);
      return;
    }
    const body = node('div', '', 'stack');
    const message = status();
    const network = field('Network', 'network', {
      values: links.map((link, i) => [String(i), link.label + ' · ' + new URL(link.url).hostname]),
    });
    const select = network.querySelector('select');
    const qr = node('img', '', 'qr');
    qr.alt = 'Scan to pair a phone';
    const input = node('input');
    input.type = 'url';
    input.readOnly = true;
    input.setAttribute('aria-label', 'Phone pairing link');
    const update = () => {
      const link = links[Number(select.value)];
      qr.src = 'data:image/svg+xml,' + encodeURIComponent(link.qr);
      input.value = link.url;
      message.textContent = '';
    };
    select.addEventListener('change', update);
    update();
    const copy = node('div', '', 'copy');
    copy.append(input, button('Copy link', async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(input.value);
        } else {
          input.focus();
          input.select();
          if (!document.execCommand('copy')) throw new Error();
        }
        message.textContent = 'Link copied.';
      } catch {
        input.focus();
        input.select();
        message.textContent = 'Copy the selected link.';
      }
    }, 'primary'));
    body.append(node('p', 'Scan the code or open the link on your phone. It works once and expires after 10 minutes.'));
    if (links.length > 1) body.append(network);
    body.append(qr, copy, message, button('Create a new link', showPair));
    show('Pair a phone', [body]);
  } catch (error) {
    if (version === modalVersion) report(loading, error);
  }
}

pairButton.addEventListener('click', () => void showPair());

function renderJoin(code) {
  const view = node('section', '', 'join');
  view.append(node('h1', 'Pair this device'));
  if (code) {
    view.append(node('p', 'Give this device a name so the server owner can recognize it.'));
    view.append(form([field('Device name', 'name', { value: 'Phone', maxLength: 60, required: true })], 'Pair device', async (data) => {
      await request('/api/pair/redeem', { method: 'POST', body: { code, name: data.get('name') } });
      history.replaceState(null, '', '/');
      viewer = await request('/api/me');
      renderLibrary();
    }));
  } else {
    view.append(node('p', 'Open Rubicon on the server computer, choose Pair a phone, and open the link on this device.'));
  }
  main.replaceChildren(view);
  main.setAttribute('aria-busy', 'false');
}

async function boot() {
  try {
    viewer = await request('/api/me');
    if (viewer.paired) {
      if (location.pathname === '/pair') history.replaceState(null, '', '/');
      renderLibrary();
    } else {
      renderJoin(location.pathname === '/pair' ? location.hash.slice(1) : '');
    }
  } catch (error) {
    main.replaceChildren(status(error.message));
    main.setAttribute('aria-busy', 'false');
  }
}

void boot();
