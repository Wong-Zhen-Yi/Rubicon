// 3D model libraries: the album list (All Models first), an album's or the whole library's model grid, and model
// cards for Home. Tiles without a thumbnail get one drawn by this browser, one at a time, and sent to the server so
// every device has it. The viewer is in model-viewer.js; the 3D drawing in model-3d.js, loaded only when needed.
import { api, bytes, fill, h, icon, store } from './lib.js';
import { emptyState } from './app.js';
import { lockButton } from './lock.js';

const PAGE = 200;
/** Thumbnails are drawn only for models up to this size: a bigger one could stall a phone. */
const THUMB_MAX_BYTES = 50 * 1024 * 1024;

const dayFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

function modelCount(n) {
  return `${n.toLocaleString()} model${n === 1 ? '' : 's'}`;
}

/** "GLB", "OBJ", "Blender". */
export function formatName(format) {
  return format === 'blend' ? 'Blender' : format.toUpperCase();
}

// ---- Thumbnails drawn here ---------------------------------------------------------------------

const queue = [];
const failed = new Set();
let drawing = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function wantsAnimated() {
  return store.get('previews', true) && !store.get('reduceMotion', false) && !reducedMotion.matches;
}

function thumbUrl(src, animated) {
  if (!animated) return src;
  return `${src}${src.includes('?') ? '&' : '?'}animated=1`;
}

function swapThumbs(model, opts) {
  for (const el of document.querySelectorAll(`[data-model-thumb="${model.id}"]`)) {
    el.replaceWith(thumbImage(model, opts));
  }
}

/**
 * Asks for a thumbnail (or rotating turntable GIF) of `model` to be drawn, to replace `holder`'s format tile. Drawn
 * in the order asked, while the page is visible and the tile is still on it; models that couldn't be drawn aren't
 * tried again this visit, and fall back to any static preview the server has.
 */
function wantThumbnail(model, holder, animated) {
  if (failed.has(model.id) || model.size > THUMB_MAX_BYTES || !globalThis.WebGLRenderingContext) {
    if (animated) holder.replaceWith(thumbImage(model, { retry: false, animated: false }));
    return;
  }
  queue.push({ model, holder, animated });
  void drain();
}

async function drain() {
  if (drawing) return;
  drawing = true;
  try {
    let three = null;
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (!job.holder.isConnected) continue;
      if (failed.has(job.model.id)) {
        if (job.animated) swapThumbs(job.model, { retry: false, animated: false });
        continue;
      }
      while (document.hidden) await new Promise((r) => setTimeout(r, 1000));
      try {
        three ??= await import('./model-3d.js');
        const blob = job.animated ? await three.drawTurntable(job.model) : await three.drawThumbnail(job.model);
        const type = job.animated ? 'video/x-motion-jpeg' : 'image/jpeg';
        const res = await fetch(`/api/models/${job.model.id}/thumb`, {
          method: 'PUT', body: blob, headers: { 'Content-Type': type, 'X-Requested-With': 'rubicon' }, credentials: 'same-origin',
        });
        if (!res.ok) throw new Error(String(res.status));
        // Every tile of this model on the page shows the new picture.
        swapThumbs(job.model, { retry: false, animated: job.animated });
      } catch {
        failed.add(job.model.id);
        if (job.animated) swapThumbs(job.model, { retry: false, animated: false });
      }
      // A breath between models, so scrolling stays smooth.
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    drawing = false;
  }
}

/** The model's thumbnail (animated turntable GIF when previews are enabled), or its format until one has been drawn. */
function thumbImage(model, { retry = true, animated = wantsAnimated() } = {}) {
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', src: thumbUrl(model.thumb, animated) });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => {
    const tile = h('span.model-format', { 'data-model-thumb': model.id }, icon('cube'), h('span', formatName(model.format)));
    img.replaceWith(tile);
    if (retry) wantThumbnail(model, tile, animated);
  }, { once: true });
  return img;
}

// ---- Pages -------------------------------------------------------------------------------------

function albumCard({ href, name, crumbs = [], count, cover, all = false }) {
  return h('a.card.album-card', { href },
    h('div.art.album-art.model-art', { class: all ? 'all-photos' : undefined },
      cover ? coverImage(cover) : h('span.model-format', icon('cube')),
      all ? h('span.album-badge', icon('grid'), 'All') : null),
    h('div.card-title', name),
    crumbs.length ? h('div.card-meta.crumbs', crumbs.join(' › ')) : null,
    h('div.card-meta', modelCount(count)),
  );
}

/** An album cover: the newest model's GIF or static thumbnail, or a cube until it has one. */
function coverImage(src) {
  const animated = wantsAnimated();
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', src: thumbUrl(src, animated) });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  let triedStatic = !animated;
  img.addEventListener('error', () => {
    if (!triedStatic) {
      triedStatic = true;
      img.src = src;
      return;
    }
    img.replaceWith(h('span.model-format', icon('cube')));
  });
  return img;
}

function modelTile(m, scope) {
  return h('a.model-tile', {
    href: `#/model/${m.id}?in=${scope}`, 'data-model': m.id, role: 'listitem', 'aria-label': `${m.name}, ${formatName(m.format)}`,
  },
    h('div.model-thumb', thumbImage(m)),
    h('div.model-name', m.name),
    h('div.model-meta', `${formatName(m.format)} · ${bytes(m.size)}`),
  );
}

/** A tile for Home's shelf, opening the viewer over All Models. */
export function modelCard(m) {
  return h('a.card.model-card', { href: `#/model/${m.id}?in=all`, 'data-model': m.id, 'aria-label': m.name },
    h('div.art.model-art', thumbImage(m)),
    h('div.card-title', m.name),
    h('div.card-meta', formatName(m.format)));
}

const ALBUM_SORTS = {
  name: { label: 'Name', compare: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) },
  newest: { label: 'Recently changed', compare: (a, b) => (b.lastShotAt ?? 0) - (a.lastShotAt ?? 0) },
  count: { label: 'Most models', compare: (a, b) => b.count - a.count },
};

/** A 3D models library: All Models, then every folder that holds models. */
export function modelsLibraryView(data) {
  const { library: lib, allModels, albums } = data;
  const el = h('div');
  if (!allModels.count) {
    fill(el, h('div.page-head', h('h1', lib.name)), emptyState('This library has no 3D models yet',
      lib.lastScanAt ? 'No 3D model files were found in its folders.' : 'The first scan has not finished yet. A whole-computer search can take a while.',
      h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')));
    return { el };
  }
  const sortKey = `albumSort.${lib.id}`;
  let sort = ALBUM_SORTS[store.get(sortKey, 'name')] ? store.get(sortKey, 'name') : 'name';
  const select = h('select', { 'aria-label': 'Sort folders', onchange() {
    sort = select.value;
    store.set(sortKey, sort);
    draw();
  } }, Object.entries(ALBUM_SORTS).map(([key, s]) => h('option', { value: key, selected: key === sort }, s.label)));
  const filter = h('input', { type: 'search', placeholder: 'Filter folders', 'aria-label': `Filter folders in ${lib.name}`, enterKeyHint: 'search', oninput: () => draw() });
  const grid = h('div.grid.album-grid');
  const count = h('div.sub');
  const draw = () => {
    const term = filter.value.trim().toLowerCase();
    const shown = albums
      .filter((a) => !term || [a.name, ...a.crumbs].join(' ').toLowerCase().includes(term))
      .sort(ALBUM_SORTS[sort].compare);
    fill(grid,
      term ? null : albumCard({ href: `#/models/${lib.id}`, name: 'All Models', all: true, ...allModels }),
      shown.map((a) => albumCard({ href: `#/album/${a.id}`, ...a })));
    count.textContent = `${modelCount(allModels.count)} in ${albums.length.toLocaleString()} folder${albums.length === 1 ? '' : 's'}`;
    if (term && !shown.length) grid.append(h('p.muted', 'No folders match.'));
  };
  draw();
  fill(el,
    h('div.page-head', h('div', h('h1', lib.name), count), h('div.toolbar', h('label.search-field.compact', icon('search'), filter), select)),
    grid,
  );
  return { el };
}

/**
 * The models of one folder (by name) or of a whole library (newest change first). Pages load as the grid nears the
 * bottom of the screen. `first` is the album's first page when the caller already has it.
 */
export async function modelGridView({ params }, scope, first = null) {
  const id = Number(params[0]);
  const url = scope === 'album' ? `/api/albums/${id}` : `/api/libraries/${id}/models`;
  first ??= await api(`${url}?offset=0&limit=${PAGE}`);
  const el = h('div.model-page');
  const back = scope === 'album' ? first.album.libraryId : id;
  const title = scope === 'album' ? first.album.name : 'All Models';
  const crumbs = scope === 'album' && first.album.crumbs.length ? h('div.sub.crumbs', first.album.crumbs.join(' › ')) : null;
  el.append(h('div.page-head',
    h('div',
      h('a.btn.ghost.small.back-link', { href: `#/library/${back}` }, icon('back'), scope === 'all' ? first.library.name : 'Folders'),
      h('h1', title),
      crumbs,
      h('div.sub', modelCount(first.total))),
    scope === 'album' ? h('div.toolbar', lockButton({ album: id }, 'folder')) : null,
  ));
  if (!first.total) {
    el.append(emptyState('No models here', 'The files in this folder may have been moved or deleted.'));
    return { el };
  }
  const grid = h('div.model-grid', { role: 'list' });
  el.append(grid);
  const add = (models) => grid.append(...models.map((m) => modelTile(m, scope)));
  add(first.models);

  let loaded = first.models.length;
  let loading = false;
  const sentinel = h('div.photo-more', { 'aria-hidden': 'true' });
  el.append(sentinel);
  const more = async () => {
    if (loading || loaded >= first.total) return;
    loading = true;
    try {
      const page = await api(`${url}?offset=${loaded}&limit=${PAGE}`);
      loaded += page.models.length;
      add(page.models);
      if (!page.models.length) loaded = first.total;
    } catch {
      // Tried again the next time the bottom comes into view.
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

/** Details for the viewer's info panel. `stats` comes from the drawn model, once it has loaded. */
export function modelFacts(m, stats) {
  const n = (x) => Math.round(x).toLocaleString();
  const dims = stats?.size ? stats.size.map((x) => (x >= 100 ? Math.round(x) : Number(x.toPrecision(3))).toLocaleString()).join(' × ') : null;
  return [
    ['Format', formatName(m.format)],
    ['File', bytes(m.size)],
    ['Changed', dayFormat.format(m.changedAt * 1000)],
    ['Triangles', stats ? n(stats.triangles) : null],
    ['Vertices', stats ? n(stats.vertices) : null],
    ['Meshes', stats ? n(stats.meshes) : null],
    ['Materials', stats ? n(stats.materials) : null],
    ['Size', dims ? `${dims} (model units)` : null],
    ['Folder', m.albumName],
    ['Location', m.path ?? null],
  ].filter(([, v]) => v);
}
