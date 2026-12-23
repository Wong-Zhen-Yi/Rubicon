// Photos libraries: the album list (All Photos first), an album's or the whole library's photo grid, and photo cards
// for Home. The full-screen viewer is in photo-viewer.js.
import { api, bytes, emptyState, fill, h, icon, store } from './lib.js';
import { hiddenNote, hideButton } from './hide.js';
import { lockButton } from './lock.js';
import { albumQuery, modelGridView } from './models.js';

/** Photos asked for at a time. The server allows up to 500. */
const PAGE = 200;

const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const dayFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** "Mar 2019 – Jul 2023", or one date when they're the same day. */
function dateRange(first, last) {
  if (!first) return '';
  const a = dayFormat.format(first * 1000);
  const b = dayFormat.format(last * 1000);
  return a === b ? a : `${a} – ${b}`;
}

function photoCount(n) {
  return `${n.toLocaleString()} photo${n === 1 ? '' : 's'}`;
}

/** A thumbnail that settles for a format tile when the server can't show the picture. */
function thumbImage(src, photo, { eager = false } = {}) {
  const img = h('img', { alt: '', loading: eager ? 'eager' : 'lazy', decoding: 'async', src });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => {
    img.replaceWith(h('span.photo-format', (photo?.format ?? '').toUpperCase() || 'Photo'));
  }, { once: true });
  return img;
}

function albumCard({ href, name, crumbs = [], count, cover, firstShotAt, lastShotAt, all = false }) {
  return h('a.card.album-card', { href },
    h('div.art.album-art', { class: all ? 'all-photos' : undefined },
      cover ? thumbImage(cover, null) : h('span.photo-format', icon('image')),
      all ? h('span.album-badge', icon('grid'), 'All') : null),
    h('div.card-title', name),
    crumbs.length ? h('div.card-meta.crumbs', crumbs.join(' › ')) : null,
    h('div.card-meta', [photoCount(count), dateRange(firstShotAt, lastShotAt)].filter(Boolean).join(' · ')),
  );
}

/** A square photo tile for Home's shelf, opening the viewer over All Photos. */
export function photoCard(p) {
  return h('a.card.photo-card', { href: `#/photo/${p.id}?in=all`, 'data-photo': p.id, 'aria-label': p.name },
    h('div.art.photo-art', thumbImage(p.thumb, p)));
}

const ALBUM_SORTS = {
  name: { label: 'Name', compare: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) },
  newest: { label: 'Newest photos', compare: (a, b) => (b.lastShotAt ?? 0) - (a.lastShotAt ?? 0) },
  oldest: { label: 'Oldest photos', compare: (a, b) => (a.firstShotAt ?? 0) - (b.firstShotAt ?? 0) },
  count: { label: 'Most photos', compare: (a, b) => b.count - a.count },
};

/** A photos library: All Photos, then every album, sorted and filtered here. */
export function photosLibraryView(data) {
  const { library: lib, allPhotos, albums } = data;
  const el = h('div');
  if (!allPhotos.count) {
    fill(el, hiddenNote(lib), h('div.page-head', h('h1', lib.name), hideButton(lib)), emptyState('This library has no photos yet',
      lib.lastScanAt ? 'No pictures were found in its folders.' : 'The first scan has not finished yet. A whole-computer search can take a while.',
      h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')));
    return { el };
  }
  const sortKey = `albumSort.${lib.id}`;
  let sort = ALBUM_SORTS[store.get(sortKey, 'name')] ? store.get(sortKey, 'name') : 'name';
  let filterTimer = 0;
  const select = h('select', { 'aria-label': 'Sort albums', onchange() {
    sort = select.value;
    store.set(sortKey, sort);
    draw();
  } }, Object.entries(ALBUM_SORTS).map(([key, s]) => h('option', { value: key, selected: key === sort }, s.label)));
  const filter = h('input', {
    type: 'search',
    placeholder: 'Filter albums',
    'aria-label': `Filter albums in ${lib.name}`,
    enterKeyHint: 'search',
    oninput() {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(draw, 120);
    },
  });
  const grid = h('div.grid.album-grid');
  const count = h('div.sub');
  const allCard = albumCard({ href: `#/photos/${lib.id}`, name: 'All Photos', all: true, ...allPhotos });
  const albumEntries = albums.map((a) => ({
    a,
    search: [a.name, ...a.crumbs].join(' ').toLowerCase(),
    node: null,
  }));
  const nodeFor = (entry) => (entry.node ??= albumCard({ href: `#/album/${entry.a.id}`, ...entry.a }));
  const noMatches = h('p.muted', 'No albums match.');
  const ALBUM_BATCH = 80;
  const sentinel = h('div.photo-more', { 'aria-hidden': 'true', hidden: true });
  let pendingNodes = [];
  let renderedCount = 0;
  const appendMore = () => {
    if (renderedCount >= pendingNodes.length) {
      sentinel.hidden = true;
      return;
    }
    const next = pendingNodes.slice(renderedCount, renderedCount + ALBUM_BATCH);
    renderedCount += next.length;
    grid.append(...next.map((item) => (item === allCard || item === noMatches ? item : nodeFor(item))));
    sentinel.hidden = renderedCount >= pendingNodes.length;
  };
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) appendMore();
  }, { rootMargin: '800px 0px' });
  observer.observe(sentinel);
  const draw = () => {
    const term = filter.value.trim().toLowerCase();
    const shown = albumEntries
      .filter((e) => !term || e.search.includes(term))
      .sort((x, y) => ALBUM_SORTS[sort].compare(x.a, y.a));
    pendingNodes = term ? shown : [allCard, ...shown];
    if (term && !shown.length) pendingNodes = [noMatches];
    renderedCount = 0;
    grid.replaceChildren();
    appendMore();
    count.textContent = `${photoCount(allPhotos.count)} in ${albums.length.toLocaleString()} album${albums.length === 1 ? '' : 's'}`;
  };
  draw();
  fill(el,
    hiddenNote(lib),
    h('div.page-head', h('div', h('h1', lib.name), count), h('div.toolbar', h('label.search-field.compact', icon('search'), filter), select, hideButton(lib))),
    grid,
    sentinel,
  );
  return { el, cleanup: () => { clearTimeout(filterTimer); observer.disconnect(); } };
}

/**
 * The photos of one album (oldest first) or of a whole library (newest first, under month headings). Pages load
 * as the grid nears the bottom of the screen, so a library of any size opens at once.
 */
export async function photoGridView({ params }, scope) {
  const id = Number(params[0]);
  const url = scope === 'album' ? `/api/albums/${id}` : `/api/libraries/${id}/photos`;
  const first = await api(`${url}?offset=0&limit=${PAGE}${scope === 'album' ? albumQuery() : ''}`);
  // An album of a 3D models library: its own grid.
  if (first.models) return modelGridView({ params }, 'album', first);
  const el = h('div.photo-page');
  const back = scope === 'album' ? first.album.libraryId : id;
  const title = scope === 'album' ? first.album.name : 'All Photos';
  const crumbs = scope === 'album' && first.album.crumbs.length ? h('div.sub.crumbs', first.album.crumbs.join(' › ')) : null;
  const dates = scope === 'album' ? dateRange(first.album.firstShotAt, first.album.lastShotAt) : '';
  const libraryName = scope === 'all' ? first.library.name : null;
  el.append(h('div.page-head',
    h('div',
      h('a.btn.ghost.small.back-link', { href: `#/library/${back}` }, icon('back'), libraryName ?? 'Albums'),
      h('h1', title),
      crumbs,
      h('div.sub', [photoCount(first.total), dates].filter(Boolean).join(' · '))),
    scope === 'album' ? h('div.toolbar', lockButton({ album: id }, 'album')) : null,
  ));
  if (!first.total) {
    el.append(emptyState('No photos here', 'The pictures in this folder may have been moved or deleted.'));
    return { el };
  }

  const into = scope === 'all' ? null : h('div.photo-grid', { role: 'list' });
  if (into) el.append(into);
  let month = '';
  let monthGrid = null;
  const add = (photos) => {
    for (const p of photos) {
      const tile = h('a.photo-tile', {
        href: `#/photo/${p.id}?in=${scope}`, 'data-photo': p.id, role: 'listitem',
        'aria-label': [p.name, p.takenAt ? dayFormat.format(p.takenAt * 1000) : null].filter(Boolean).join(', '),
      }, thumbImage(p.thumb, p));
      if (into) {
        into.append(tile);
        continue;
      }
      const name = monthFormat.format(p.shotAt * 1000);
      if (name !== month) {
        month = name;
        monthGrid = h('div.photo-grid', { role: 'list', 'aria-label': name });
        el.append(h('h2.photo-month', name), monthGrid);
      }
      monthGrid.append(tile);
    }
  };
  add(first.photos);

  let loaded = first.photos.length;
  let loading = false;
  const sentinel = h('div.photo-more', { 'aria-hidden': 'true' });
  el.append(sentinel);
  const more = async () => {
    if (loading || loaded >= first.total) return;
    loading = true;
    try {
      const page = await api(`${url}?offset=${loaded}&limit=${PAGE}`);
      loaded += page.photos.length;
      add(page.photos);
      if (!page.photos.length) loaded = first.total;
    } catch {
      // Try again the next time the bottom comes into view.
    } finally {
      loading = false;
    }
    if (loaded >= first.total) {
      observer.disconnect();
      sentinel.remove();
    } else if (sentinel.getBoundingClientRect().top < innerHeight + 1200) {
      void more();
    }
  };
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) void more();
  }, { rootMargin: '1200px 0px' });
  observer.observe(sentinel);
  return { el, cleanup: () => observer.disconnect() };
}

/** Details for the viewer's info panel. */
export function photoFacts(p) {
  return [
    ['Taken', p.takenAt ? new Date(p.takenAt * 1000).toLocaleString() : null],
    ['File changed', p.takenAt ? null : new Date(p.shotAt * 1000).toLocaleString()],
    ['Size', p.width && p.height ? `${p.width} × ${p.height}` : null],
    ['File', `${bytes(p.size)}, ${p.format.toUpperCase()}`],
    ['Camera', p.camera],
    ['Album', p.albumName],
    ['Location', p.path ?? null],
  ].filter(([, v]) => v);
}
