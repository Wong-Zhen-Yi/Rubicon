import { api, h, icon, languageName, resolutionLabel, store, toast } from './lib.js';

export function libraryTools(lib, entries, grid, refresh) {
  const key = 'browse.' + lib.id;
  const values = store.get(key, {});
  const tools = h('div.browse-tools');
  const controls = new Map();
  const buttons = new Map();
  const series = lib.type === 'shows';
  const unique = read => [...new Set(entries.flatMap(({ x }) => read(x)).filter(Boolean))];
  const states = ['All', 'Unwatched', 'In progress', 'Watched'];
  const group = h('div.segment', { role: 'group', 'aria-label': 'Watch status' });
  for (const name of states) {
    const button = h('button', { type: 'button', onclick: () => change('status', name) }, name);
    group.append(button);
    buttons.set(name, button);
  }
  const filters = h('div.library-filters');
  const filterLabel = h('span');
  const expand = h('button.btn.expand-filters', { type: 'button', 'aria-expanded': 'false', onclick() {
    filters.hidden = !filters.hidden;
    expand.setAttribute('aria-expanded', String(!filters.hidden));
  } }, icon('quality'), filterLabel);
  filters.hidden = true;
  tools.append(group, expand);
  function select(id, label, options) {
    const control = h('select', { 'aria-label': label, onchange: () => change(id, control.value) },
      h('option', { value: '' }, label),
      options.map(value => h('option', { value }, id === 'language' ? languageName(value) || 'Unknown' : value)));
    control.value = values[id] || '';
    if (control.selectedIndex < 0) control.selectedIndex = 0;
    values[id] = control.value;
    controls.set(id, control);
    (id === 'layout' ? tools : filters).append(control);
  }
  select('year', 'Year', unique(x => x.year).sort((a,b) => b-a));
  if (!series) {
    select('resolution', 'Resolution', unique(x => resolutionLabel(x.height)));
    select('runtime', 'Runtime', ['Under 90 min', '90–120 min', 'Over 120 min']);
    select('language', 'Audio', unique(x => x.languages || []).sort());
  }
  select('layout', 'Default view', ['Compact grid', 'Comfortable grid', 'Large posters', 'List']);
  const letters = unique(x => Array.from(x.title.trim())[0]?.toLocaleUpperCase()).sort((a,b) => a.localeCompare(b));
  const index = h('div.letter-index', { role: 'group', 'aria-label': 'Title initials' });
  for (const letter of letters) index.append(h('button', { type: 'button', onclick: () => change('initial', values.initial === letter ? '' : letter) }, letter));
  const reset = h('button.btn', { type: 'button', onclick: () => { clear(); refresh(); } }, 'Reset filters');
  tools.append(reset, filters);
  function sync() {
    for (const [name, button] of buttons) button.setAttribute('aria-pressed', String(name === (values.status || 'All')));
    for (const button of index.children) button.setAttribute('aria-pressed', String(button.textContent === values.initial));
    grid.dataset.layout = values.layout || '';
    const count = [...controls].filter(([id, c]) => id !== 'layout' && c.value).length;
    filterLabel.textContent = count ? 'Filters (' + count + ')' : 'Filters';
    reset.hidden = !(values.initial || values.status && values.status !== 'All' || count);
    store.set(key, values);
  }
  function change(id, value) {
    values[id] = value;
    sync();
    refresh();
  }
  function clear() {
    for (const [id, c] of controls) if (id !== 'layout') values[id] = c.value = '';
    values.initial = values.status = '';
    sync();
  }
  if (!letters.includes(values.initial)) values.initial = '';
  sync();
  function matches({ x }) {
    const done = series ? x.episodes && x.watched === x.episodes : x.watched;
    const status = done ? 'Watched' : (series ? x.lastWatchedAt : x.position) ? 'In progress' : 'Unwatched';
    const runtime = !x.duration ? '' : x.duration < 5400 ? 'Under 90 min' : x.duration <= 7200 ? '90–120 min' : 'Over 120 min';
    return (!values.status || values.status === 'All' || status === values.status)
      && (!values.year || String(x.year) === values.year)
      && (!values.resolution || resolutionLabel(x.height) === values.resolution)
      && (!values.language || x.languages?.includes(values.language))
      && (!values.runtime || runtime === values.runtime)
      && (!values.initial || x.title.trim().toLocaleUpperCase().startsWith(values.initial));
  }
  return { tools, index, matches, clear, filteringStatus: () => values.status && values.status !== 'All' };
}

const savedKeys = () => store.get('watchlist', []);
const keyOf = x => (x.kind ? 'i' : 's') + x.id;

export async function savedTitles(opts) {
  const keys = savedKeys();
  const titles = [];
  for (let i = 0; i < keys.length; i += 100) {
    titles.push(...await api('/api/saved?keys=' + keys.slice(i, i + 100).join(','), opts));
  }
  return titles;
}

export function saveButton(x) {
  const key = keyOf(x);
  const label = () => savedKeys().includes(key) ? 'Remove from watchlist' : 'Add to watchlist';
  const button = h('button.btn', { type: 'button', onclick() {
    const keys = savedKeys();
    const remove = keys.includes(key);
    store.set('watchlist', remove ? keys.filter(k => k !== key) : [key, ...keys]);
    button.textContent = label();
    toast(remove ? 'Removed from watchlist' : 'Added to watchlist');
    window.dispatchEvent(new Event('watchlistchange'));
    button.closest('dialog')?.close();
  } }, label());
  return button;
}

export function interactiveCard(x, link, watchHref) {
  const series = !x.kind;
  const badges = [resolutionLabel(x.height), x.hdr && 'HDR', x.hasSubs && 'CC'].filter(Boolean);
  if (badges.length && store.get('badges', true)) link.querySelector('.art').append(h('span.formats', badges.join(' · ')));
  const more = h('button.card-more', { type: 'button', 'aria-label': 'Options for ' + x.title, onclick: open }, '•••');
  const play = x.kind && link.getAttribute('href').startsWith('#/item/')
    ? h('a.quick-play', { href: watchHref(x), 'aria-label': (x.position && !x.watched ? 'Resume ' : 'Play ') + x.title }, icon('play')) : null;
  const card = h('div.card-wrap', link, more, play);
  let hold;
  link.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse') {
      const { clientX, clientY } = e;
      hold = setTimeout(open, 550);
      link.onpointermove = move => {
        if (Math.hypot(move.clientX - clientX, move.clientY - clientY) > 10) {
          clearTimeout(hold);
          link.onpointermove = null;
        }
      };
    }
  });
  for (const event of ['pointerup', 'pointercancel', 'pointerleave']) {
    link.addEventListener(event, () => {
      clearTimeout(hold);
      link.onpointermove = null;
    });
  }
  link.addEventListener('contextmenu', e => {
    if (e.pointerType === 'touch') {
      e.preventDefault();
      open();
    }
  });
  function open() {
    if (!link.isConnected || document.querySelector('dialog[open]')) return;
    const done = series ? x.watched === x.episodes : x.watched;
    const url = '/api/' + (series ? 'series/' : 'items/') + x.id;
    const dialog = h('dialog.card-actions', { 'aria-label': x.title },
      h('h2', x.title),
      h('button.btn.primary', { type: 'button', async onclick() {
        try {
          const data = series ? await api(url) : null;
          const target = series ? data.nextUp || data.episodes[0] : x;
          if (!target) return toast('No episodes available');
          if (dialog.open) location.hash = watchHref(target);
          dialog.close();
        } catch (e) { toast(e.message); }
      } }, icon('play'), x.position && !done ? 'Resume' : 'Play'),
      saveButton(x),
      h('button.btn', { type: 'button', async onclick() {
        try {
          await api(url + '/watched', { method: 'POST', body: { watched: !done } });
          dialog.close();
          toast(done ? 'Marked unwatched' : 'Marked watched');
        } catch (e) { toast(e.message); }
      } }, done ? 'Mark unwatched' : 'Mark watched'),
      h('a.btn', { href: '#' + url.slice(4).replace('/items/', '/item/'), onclick: () => dialog.close() }, 'View details'),
      h('button.btn', { type: 'button', onclick: () => dialog.close() }, 'Close'));
    const dismiss = () => dialog.close();
    window.addEventListener('hashchange', dismiss);
    dialog.addEventListener('close', () => {
      window.removeEventListener('hashchange', dismiss);
      dialog.remove();
    }, { once: true });
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
    dialog.showModal();
  }
  return card;
}
