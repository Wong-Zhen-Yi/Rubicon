// 3D model libraries: the album list (All Models first), an album's or the whole library's model grid, and model
// cards for Home. Tiles without a thumbnail get one drawn by this browser, one at a time, and sent to the server so
// every device has it. The viewer is in model-viewer.js; the 3D drawing in model-3d.js, loaded only when needed.
import { announce, api, bytes, emptyState, fill, h, icon, store, toast } from './lib.js';
import { hiddenNote, hideButton } from './hide.js';
import { lockButton } from './lock.js';

const PAGE = 200;
/** Thumbnails are drawn only for models up to this size: a bigger one could stall a phone. */
const THUMB_MAX_BYTES = 50 * 1024 * 1024;
/** GLB and Blender files draw up to this size too, since the server sends lighter copies with smaller textures. */
const LIGHT_THUMB_MAX_BYTES = 300 * 1024 * 1024;
/** How many models a folder card will try before giving up on a cover thumbnail. */
const MAX_COVER_TRIES = 4;
const coarsePointer = matchMedia('(pointer: coarse)');

function tooBigToDraw(model) {
  const light = model.format === 'glb' || model.format === 'blend';
  return model.size > (light ? LIGHT_THUMB_MAX_BYTES : THUMB_MAX_BYTES);
}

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
const pending = new Set();
const failed = new Set();
const coverFallbacks = new WeakMap();
let drawing = false;
let activeId = null;
let resumeWake = null;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

export function wantsAnimated() {
  return store.get('previews', true) && !store.get('reduceMotion', false) && !reducedMotion.matches;
}

export function thumbUrl(src, animated) {
  if (!animated) return src;
  return `${src}${src.includes('?') ? '&' : '?'}animated=1`;
}

function viewerOpen() {
  return document.documentElement.classList.contains('photo-open');
}

function thumbTargets(id) {
  return [...document.querySelectorAll(`[data-model-thumb="${id}"], [data-model-cover="${id}"]`)];
}

function setRendering(id, on) {
  for (const el of thumbTargets(id)) {
    if (el.classList.contains('model-format')) el.classList.toggle('is-rendering', on);
  }
}

function swapThumbs(model, { animated }) {
  for (const el of document.querySelectorAll(`[data-model-thumb="${model.id}"]`)) {
    el.replaceWith(thumbImage(model, { retry: false, animated }));
  }
  const src = thumbUrl(model.thumb, animated);
  for (const el of document.querySelectorAll(`[data-model-cover="${model.id}"]`)) {
    // Keep an already-loaded static cover in place on animated failure instead of flashing it.
    if (!animated && el.tagName === 'IMG') {
      delete el.dataset.modelCover;
      continue;
    }
    el.replaceWith(loadedCoverImage(src, model.id));
  }
}

function failCoverTargets(id) {
  for (const el of document.querySelectorAll(`[data-model-cover="${id}"]`)) {
    if (el.tagName === 'IMG') {
      // Static cover already loaded, or still loading (its error handler checks `failed` if it 404s).
      if (el.classList.contains('loaded')) delete el.dataset.modelCover;
      continue;
    }
    delete el.dataset.modelCover;
    const fb = coverFallbacks.get(el);
    if (fb) void nextCoverFallback(el, fb);
  }
}

async function nextCoverFallback(el, fb) {
  if (!fb || !el.isConnected || fb.tried.size >= MAX_COVER_TRIES || fb.tried.size >= fb.count) return;
  if (!fb.candidates) {
    if (fb.loading) return;
    fb.loading = true;
    try {
      const url = fb.scope === 'all'
        ? `/api/libraries/${fb.scopeId}/models?offset=0&limit=12&sort=size&order=desc`
        : `/api/albums/${fb.scopeId}?offset=0&limit=12&sort=size&order=desc`;
      const page = await api(url);
      fb.candidates = page.models ?? [];
    } catch {
      fb.candidates = [];
      return;
    } finally {
      fb.loading = false;
    }
  }
  if (!el.isConnected) return;
  const untried = fb.candidates.filter((m) => !fb.tried.has(m.id) && !failed.has(m.id));
  const next = untried.find((m) => !tooBigToDraw(m)) ?? untried[0];
  if (!next) return;
  el.replaceWith(coverImage(next.thumb, fb));
}

function requeueCovers(root) {
  const animated = wantsAnimated();
  for (const el of root.querySelectorAll('span[data-model-cover]')) {
    const id = Number(el.dataset.modelCover);
    if (!Number.isFinite(id)) continue;
    if (failed.has(id)) {
      delete el.dataset.modelCover;
      const fb = coverFallbacks.get(el);
      if (fb) void nextCoverFallback(el, fb);
    } else if (!pending.has(id)) {
      wantCoverThumbnail(id, el.dataset.modelCoverSrc ?? `/api/models/${id}/thumb`, animated);
    }
  }
}
/** Updates any visible tile or folder cover of `model` after the viewer saves a fresh poster for it. */
export function refreshModelThumb(model, animated = wantsAnimated()) {
  failed.delete(model.id);
  swapThumbs(model, { animated });
  if (!animated) return;
  const src = thumbUrl(model.thumb, true);
  for (const el of document.querySelectorAll(`[data-model-static="${model.id}"]`)) {
    el.replaceWith(el.closest('.album-art') ? loadedCoverImage(src, model.id) : thumbImage(model, { retry: false, animated: true }));
  }
}

/** Wakes the background poster queue immediately when the full-screen viewer closes. */
export function resumeModelThumbs() {
  resumeWake?.();
  resumeWake = null;
  if (queue.length) void drain();
}

function viewportScore(id) {
  let best = Infinity;
  const mid = innerHeight / 2;
  for (const el of thumbTargets(id)) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth) return 0;
    const dist = Math.abs((r.top + r.bottom) / 2 - mid);
    if (dist < best) best = dist;
  }
  return best;
}

/** Picks the next connected job, preferring tiles currently on screen over ones scrolled out of view. */
function pickNextJob() {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!thumbTargets(queue[i].id).length) {
      pending.delete(queue[i].id);
      queue.splice(i, 1);
    }
  }
  if (!queue.length) return null;
  let bestIdx = 0;
  let bestScore = viewportScore(queue[0].id);
  for (let i = 1; i < queue.length && bestScore > 0; i++) {
    const score = viewportScore(queue[i].id);
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return queue.splice(bestIdx, 1)[0];
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      if (resumeWake === wake) resumeWake = null;
      resolve();
    }, ms);
    const wake = () => {
      clearTimeout(t);
      resolve();
    };
    resumeWake = wake;
  });
}

/**
 * Asks for a thumbnail (or rotating turntable GIF) of `model` to be drawn, to replace `holder`'s format tile. Drawn
 * visible tiles first, while the page is visible and the viewer is closed; models that couldn't be drawn aren't
 * tried again this visit, and fall back to any static preview the server has.
 */
function wantThumbnail(model, holder, animated) {
  if (failed.has(model.id) || tooBigToDraw(model) || !globalThis.WebGLRenderingContext) {
    if (animated) holder.replaceWith(thumbImage(model, { retry: false, animated: false }));
    return;
  }
  if (pending.has(model.id)) return;
  pending.add(model.id);
  queue.push({ id: model.id, model, animated });
  void drain();
}

function wantCoverThumbnail(id, thumb, animated) {
  if (failed.has(id) || pending.has(id) || !globalThis.WebGLRenderingContext) return;
  pending.add(id);
  queue.push({ id, model: null, thumb, animated });
  void drain();
}

function reportPermanentFailure(model) {
  if (!model || model.hasThumb) return;
  void fetch(`/api/models/${model.id}/thumb-failed`, {
    method: 'POST', headers: { 'X-Requested-With': 'rubicon' }, credentials: 'same-origin',
  }).catch(() => {});
}

function isPermanentRenderError(err) {
  if (!err || err.transient) return false;
  if (err.permanent) return true;
  if (err instanceof TypeError) return false;
  const msg = String(err?.message ?? err ?? '');
  return !/\b(401|403|404|413|429|5\d\d)\b/.test(msg);
}

async function drain() {
  if (drawing) return;
  drawing = true;
  try {
    let three = null;
    for (let job = pickNextJob(); job; job = pickNextJob()) {
      while (document.hidden || viewerOpen()) {
        await sleep(400);
        if (!thumbTargets(job.id).length) break;
      }
      if (!thumbTargets(job.id).length) {
        pending.delete(job.id);
        continue;
      }
      let model = job.model;
      let requeued = false;
      activeId = job.id;
      setRendering(job.id, true);
      try {
        if (!model) {
          model = await api(`/api/models/${job.id}`);
          if (!model.canView) throw Object.assign(new Error('unviewable'), { permanent: true });
          if (tooBigToDraw(model)) throw Object.assign(new Error('skip'), { transient: true });
        }
        if (failed.has(model.id)) {
          if (job.animated) swapThumbs(model, { animated: false });
          continue;
        }
        three ??= await import('./model-3d.js');
        const shouldStop = () => !thumbTargets(job.id).length || viewerOpen();
        const compact = coarsePointer.matches;
        const blob = job.animated
          ? await three.drawTurntable(model, { shouldStop, compact })
          : await three.drawThumbnail(model, { compact });
        if (!blob) {
          if (viewerOpen() && thumbTargets(job.id).length) {
            queue.unshift(job);
            requeued = true;
          } else if (thumbTargets(job.id).length) {
            throw Object.assign(new Error('empty'), { permanent: true });
          }
          continue;
        }
        const type = job.animated ? 'video/x-motion-jpeg' : 'image/jpeg';
        const res = await fetch(`/api/models/${model.id}/thumb`, {
          method: 'PUT', body: blob, headers: { 'Content-Type': type, 'X-Requested-With': 'rubicon' }, credentials: 'same-origin',
        });
        if (!res.ok) throw Object.assign(new Error(String(res.status)), { transient: true });
        // Every tile and folder cover of this model on the page shows the new picture.
        swapThumbs(model, { animated: job.animated });
      } catch (err) {
        failed.add(job.id);
        if (model && isPermanentRenderError(err)) reportPermanentFailure(model);
        if (job.animated && model) {
          for (const el of document.querySelectorAll(`[data-model-thumb="${model.id}"]`)) {
            el.replaceWith(thumbImage(model, { retry: false, animated: false }));
          }
        }
        failCoverTargets(job.id);
      } finally {
        activeId = null;
        setRendering(job.id, false);
        if (!requeued) pending.delete(job.id);
      }
      // A breath between models, so scrolling stays smooth.
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    drawing = false;
  }
}

/** The model's thumbnail (animated turntable GIF when previews are enabled), or its format until one has been drawn. */
function thumbImage(model, { retry = true, animated = wantsAnimated() } = {}) {
  const attrs = { alt: '', loading: 'lazy', decoding: 'async', src: thumbUrl(model.thumb, animated) };
  if (!animated) attrs['data-model-static'] = model.id;
  const img = h('img', attrs);
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => {
    const tile = h('span.model-format', { 'data-model-thumb': model.id }, icon('cube'), h('span', formatName(model.format)));
    if (activeId === model.id) tile.classList.add('is-rendering');
    img.replaceWith(tile);
    if (retry) wantThumbnail(model, tile, animated);
  }, { once: true });
  return img;
}

// ---- Pages -------------------------------------------------------------------------------------

function albumCard({ href, name, crumbs = [], count, size, cover, all = false, fallback = null }) {
  return h('a.card.album-card', { href },
    h('div.art.album-art.model-art', { class: all ? 'all-photos' : undefined },
      cover ? coverImage(cover, fallback) : h('span.model-format', icon('cube')),
      all ? h('span.album-badge', icon('grid'), 'All') : null),
    h('div.card-title', name),
    crumbs.length ? h('div.card-meta.crumbs', crumbs.join(' › ')) : null,
    h('div.card-meta', `${modelCount(count)} · ${bytes(size)}`),
  );
}

function loadedCoverImage(src, id = null) {
  const attrs = { alt: '', loading: 'lazy', decoding: 'async', src };
  if (id !== null && !src.includes('animated=1')) attrs['data-model-static'] = id;
  const img = h('img', attrs);
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => img.replaceWith(h('span.model-format', icon('cube'))), { once: true });
  return img;
}

/** An album cover: the main model's GIF or static thumbnail, rendered automatically if missing, with fallback. */
function coverImage(src, fallback = null) {
  const animated = wantsAnimated();
  const idMatch = /^\/api\/models\/(\d+)\/thumb\b/.exec(src);
  const id = idMatch ? Number(idMatch[1]) : null;
  if (fallback && id !== null) fallback.tried.add(id);
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', src: thumbUrl(src, animated) });
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  let triedStatic = !animated;
  img.addEventListener('error', () => {
    if (!triedStatic) {
      triedStatic = true;
      if (id !== null && !failed.has(id)) {
        img.dataset.modelCover = String(id);
        img.dataset.modelStatic = String(id);
        if (fallback) coverFallbacks.set(img, fallback);
        wantCoverThumbnail(id, src, true);
      }
      img.src = src;
      return;
    }
    const alreadyFailed = id !== null && failed.has(id);
    const tile = h('span.model-format', id !== null && !alreadyFailed ? { 'data-model-cover': id, 'data-model-cover-src': src } : {}, icon('cube'));
    if (fallback) coverFallbacks.set(tile, fallback);
    if (id !== null && activeId === id) tile.classList.add('is-rendering');
    img.replaceWith(tile);
    if (alreadyFailed) {
      if (fallback) void nextCoverFallback(tile, fallback);
    } else if (id !== null && !animated) {
      wantCoverThumbnail(id, src, false);
    }
  });
  return img;
}

function modelTile(m, scope, by) {
  return h('a.model-tile', {
    href: `#/model/${m.id}?in=${scope}${sortQuery(scope, by)}`, 'data-model': m.id, role: 'listitem', 'aria-label': `${m.name}, ${formatName(m.format)}`,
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
  size: { label: 'Largest', compare: (a, b) => b.size - a.size },
};

/** How a grid of models can be sorted, by the server (MODEL_SORTS in catalog.ts). `orders` names `dir` first. */
const MODEL_SORTS = {
  name: { label: 'Name', dir: 'asc', orders: ['A to Z', 'Z to A'] },
  changed: { label: 'Date changed', dir: 'desc', orders: ['Newest first', 'Oldest first'] },
  size: { label: 'File size', dir: 'desc', orders: ['Largest first', 'Smallest first'] },
};
const USUAL_SORT = { album: 'name', all: 'changed' };

/** The order last chosen in this browser: one for every folder, and one for All Models. */
function savedSort(scope) {
  const saved = store.get(`modelSort.${scope}`, null);
  const sort = Object.hasOwn(MODEL_SORTS, saved?.sort ?? '') ? saved.sort : USUAL_SORT[scope];
  return { sort, order: saved?.sort === sort && ['asc', 'desc'].includes(saved.order) ? saved.order : MODEL_SORTS[sort].dir };
}

/** An order as address parameters, or nothing for the usual one. The viewer passes them on, to step the same way. */
function sortQuery(scope, { sort, order }) {
  return sort === USUAL_SORT[scope] && order === MODEL_SORTS[sort].dir ? '' : `&sort=${sort}&order=${order}`;
}

/** The first page of a folder of models, in the order last chosen. A folder of photos ignores the order. */
export function albumQuery() {
  return sortQuery('album', savedSort('album'));
}

/** A 3D models library: All Models, then every folder that holds models. */
export function modelsLibraryView(data) {
  const { library: lib, allModels, albums } = data;
  const el = h('div');
  if (!allModels.count) {
    fill(el, hiddenNote(lib), h('div.page-head', h('h1', lib.name), hideButton(lib)), emptyState('This library has no 3D models yet',
      lib.lastScanAt ? 'No 3D model files were found in its folders.' : 'The first scan has not finished yet. A whole-computer search can take a while.',
      h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')));
    return { el };
  }
  const sortKey = `albumSort.${lib.id}`;
  let sort = ALBUM_SORTS[store.get(sortKey, 'name')] ? store.get(sortKey, 'name') : 'name';
  let filterTimer = 0;
  const select = h('select', { 'aria-label': 'Sort folders', onchange() {
    sort = select.value;
    store.set(sortKey, sort);
    draw();
  } }, Object.entries(ALBUM_SORTS).map(([key, s]) => h('option', { value: key, selected: key === sort }, s.label)));
  const filter = h('input', {
    type: 'search',
    placeholder: 'Filter folders',
    'aria-label': `Filter folders in ${lib.name}`,
    enterKeyHint: 'search',
    oninput() {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(draw, 120);
    },
  });
  const grid = h('div.grid.album-grid');
  const count = h('div.sub');
  const makeFallback = (scope, scopeId, count) => (count > 1 ? { scope, scopeId, count, tried: new Set(), candidates: null, loading: false } : null);
  const allCard = albumCard({ href: `#/models/${lib.id}`, name: 'All Models', all: true, fallback: makeFallback('all', lib.id, allModels.count), ...allModels });
  const albumEntries = albums.map((a) => ({
    a,
    search: [a.name, ...a.crumbs].join(' ').toLowerCase(),
    node: albumCard({ href: `#/album/${a.id}`, fallback: makeFallback('album', a.id, a.count), ...a }),
  }));
  const noMatches = h('p.muted', 'No folders match.');
  const draw = () => {
    const term = filter.value.trim().toLowerCase();
    const shown = albumEntries
      .filter((e) => !term || e.search.includes(term))
      .sort((x, y) => ALBUM_SORTS[sort].compare(x.a, y.a));
    const nodes = term ? shown.map((e) => e.node) : [allCard, ...shown.map((e) => e.node)];
    if (term && !shown.length) nodes.push(noMatches);
    grid.replaceChildren(...nodes);
    requeueCovers(grid);
    count.textContent = `${modelCount(allModels.count)} in ${albums.length.toLocaleString()} folder${albums.length === 1 ? '' : 's'}`;
  };
  draw();
  fill(el,
    hiddenNote(lib),
    h('div.page-head', h('div', h('h1', lib.name), count), h('div.toolbar', h('label.search-field.compact', icon('search'), filter), select, hideButton(lib))),
    grid,
  );
  return { el, cleanup: () => clearTimeout(filterTimer) };
}

/**
 * The models of one folder (by name) or of a whole library (newest change first), or in the order chosen here. Pages
 * load as the grid nears the bottom of the screen. `first` is the album's first page, asked for with `albumQuery`,
 * when the caller already has it.
 */
export async function modelGridView({ params }, scope, first = null) {
  const id = Number(params[0]);
  const url = scope === 'album' ? `/api/albums/${id}` : `/api/libraries/${id}/models`;
  let by = savedSort(scope);
  const load = (offset) => api(`${url}?offset=${offset}&limit=${PAGE}${sortQuery(scope, by)}`);
  first ??= await load(0);
  const el = h('div.model-page');
  const back = scope === 'album' ? first.album.libraryId : id;
  const title = scope === 'album' ? first.album.name : 'All Models';
  const crumbs = scope === 'album' && first.album.crumbs.length ? h('div.sub.crumbs', first.album.crumbs.join(' › ')) : null;
  const sortBy = h('select', { 'aria-label': 'Sort by', onchange() {
    by = { sort: sortBy.value, order: MODEL_SORTS[sortBy.value].dir };
    fillOrder();
    void resort();
  } }, Object.entries(MODEL_SORTS).map(([key, s]) => h('option', { value: key, selected: key === by.sort }, s.label)));
  const order = h('select', { 'aria-label': 'Order', onchange() {
    by = { ...by, order: order.value };
    void resort();
  } });
  const fillOrder = () => {
    const { dir, orders } = MODEL_SORTS[by.sort];
    const dirs = dir === 'asc' ? ['asc', 'desc'] : ['desc', 'asc'];
    fill(order, dirs.map((d, i) => h('option', { value: d, selected: d === by.order }, orders[i])));
  };
  fillOrder();
  el.append(h('div.page-head',
    h('div',
      h('a.btn.ghost.small.back-link', { href: `#/library/${back}` }, icon('back'), scope === 'all' ? first.library.name : 'Folders'),
      h('h1', title),
      crumbs,
      h('div.sub', modelCount(first.total))),
    h('div.toolbar', first.total ? [sortBy, order] : null, scope === 'album' ? lockButton({ album: id }, 'folder') : null),
  ));
  if (!first.total) {
    el.append(emptyState('No models here', 'The files in this folder may have been moved or deleted.'));
    return { el };
  }
  const grid = h('div.model-grid', { role: 'list' });
  el.append(grid);
  const add = (models) => grid.append(...models.map((m) => modelTile(m, scope, by)));
  add(first.models);

  let { total } = first;
  let loaded = first.models.length;
  let loading = false;
  // Counts changes of order, so a page asked for in an earlier one is thrown away.
  let round = 0;
  const sentinel = h('div.photo-more', { 'aria-hidden': 'true' });
  el.append(sentinel);
  const more = async () => {
    if (loading || loaded >= total) return;
    const asked = round;
    loading = true;
    try {
      const page = await load(loaded);
      if (asked !== round) return;
      loaded += page.models.length;
      add(page.models);
      if (!page.models.length) loaded = total;
    } catch {
      // Tried again the next time the bottom comes into view.
    } finally {
      if (asked === round) loading = false;
    }
    if (asked === round && loaded < total && sentinel.getBoundingClientRect().top < innerHeight + 1200) {
      void more();
    }
  };
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) void more();
  }, { rootMargin: '1200px 0px' });
  observer.observe(sentinel);

  /** Starts the grid again in the order now chosen. The old one stays until the new one is here. */
  let shown = by;
  const resort = async () => {
    const asked = ++round;
    loading = true;
    grid.setAttribute('aria-busy', 'true');
    try {
      const page = await load(0);
      if (asked !== round) return;
      shown = by;
      store.set(`modelSort.${scope}`, by);
      total = page.total;
      loaded = page.models.length;
      grid.replaceChildren();
      add(page.models);
      const { label, dir, orders } = MODEL_SORTS[by.sort];
      announce(`Sorted by ${label.toLowerCase()}, ${orders[by.order === dir ? 0 : 1].toLowerCase()}`);
    } catch (err) {
      if (asked !== round) return;
      by = shown;
      sortBy.value = by.sort;
      fillOrder();
      toast(err.message, 'error');
    } finally {
      if (asked === round) {
        loading = false;
        grid.removeAttribute('aria-busy');
      }
    }
    // The bottom may already be in view, which the observer doesn't report again.
    if (asked === round && sentinel.getBoundingClientRect().top < innerHeight + 1200) void more();
  };
  return {
    el,
    cleanup() {
      round++;
      observer.disconnect();
    },
  };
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
