// 3D model libraries: the album list (All Models first), an album's or the whole library's model grid, and model
// cards for Home. Tiles without a thumbnail get one drawn by this browser, one at a time, and sent to the server so
// every device has it. The viewer is in model-viewer.js; the 3D drawing in model-3d.js, loaded only when needed.
import { announce, api, byName, bytes, emptyState, fill, h, icon, longList, store, tileSizePicker, toast } from './lib.js';
import { createColumnToggle } from './columns.js';
import { hiddenNote, hideButton } from './hide.js';
import { lockButton, lockedNote } from './lock.js';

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
  return store.get('modelTurntables', false) && !store.get('reduceMotion', false) && !reducedMotion.matches;
}

export function thumbUrl(src, animated) {
  if (!animated) return src;
  return `${src}${src.includes('?') ? '&' : '?'}animated=1`;
}

/** Something covers the page: a viewer, or "Pair a device", behind which nothing may use the graphics card. */
function viewerOpen() {
  const { classList } = document.documentElement;
  return classList.contains('photo-open') || classList.contains('pairing-open');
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

/** What waits for a picture on this page, by model: one look at the page, not one for every job. */
function waitingTargets() {
  const byId = new Map();
  for (const el of document.querySelectorAll('[data-model-thumb], [data-model-cover]')) {
    const id = Number(el.dataset.modelThumb ?? el.dataset.modelCover);
    if (byId.has(id)) byId.get(id).push(el);
    else byId.set(id, [el]);
  }
  return byId;
}

function viewportScore(targets) {
  let best = Infinity;
  const mid = innerHeight / 2;
  for (const el of targets) {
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
  const waiting = waitingTargets();
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!waiting.has(queue[i].id)) {
      pending.delete(queue[i].id);
      queue.splice(i, 1);
    }
  }
  if (!queue.length) return null;
  let bestIdx = 0;
  let bestScore = viewportScore(waiting.get(queue[0].id));
  for (let i = 1; i < queue.length && bestScore > 0; i++) {
    const score = viewportScore(waiting.get(queue[i].id));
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

/** Files smaller than this are treated as tiny helper meshes (matches HELPER_MODEL_MAX_BYTES in src/catalog.ts). */
const HELPER_MAX_BYTES = 100 * 1024;
/** Generic path folders skipped when inferring a project root from a folder's breadcrumbs. */
const GENERIC_DIRS = new Set([
  'home', 'users', 'user', 'documents', 'desktop', 'downloads', 'github', 'gitlab', 'repos', 'repositories',
  'projects', 'work', 'workspace', 'media', 'assets', '3d', 'models', '3d models', '3d-models', 'library', 'mnt', 'volumes',
]);

/** Groups an album under a meaningful project root from its breadcrumbs (works for both folder and whole-computer libraries). */
function projectOf(album) {
  const crumbs = album.crumbs ?? [];
  if (!crumbs.length) return null;
  let i = 0;
  // Skip OS home prefix like home/<username> or Users/<username>.
  if (i + 1 < crumbs.length && (crumbs[i].toLowerCase() === 'home' || crumbs[i].toLowerCase() === 'users')) i += 2;
  // Skip Windows drive roots like C: or /mnt/<drive>.
  if (i < crumbs.length && /^[a-z]:$/i.test(crumbs[i])) i++;
  if (i + 1 < crumbs.length && (crumbs[i].toLowerCase() === 'mnt' || crumbs[i].toLowerCase() === 'volumes')) i += 2;
  while (i < crumbs.length && GENERIC_DIRS.has(crumbs[i].toLowerCase())) i++;
  const idx = i < crumbs.length ? i : crumbs.length - 1;
  return {
    key: crumbs.slice(0, idx + 1).join('/').toLowerCase(),
    name: crumbs[idx],
    path: crumbs.slice(0, idx + 1).join(' › '),
    subCrumbs: crumbs.slice(idx + 1),
  };
}

const FORMAT_GROUPS = [
  { key: 'all', label: 'All', match: () => true },
  { key: 'glb', label: 'GLB / glTF', match: (fmts) => fmts.includes('glb') || fmts.includes('gltf') },
  { key: 'blend', label: 'Blender', match: (fmts) => fmts.includes('blend') },
  { key: 'print', label: 'STL / 3MF', match: (fmts) => fmts.includes('stl') || fmts.includes('3mf') || fmts.includes('amf') },
  { key: 'fbx', label: 'FBX', match: (fmts) => fmts.includes('fbx') },
  { key: 'obj', label: 'OBJ', match: (fmts) => fmts.includes('obj') },
  { key: 'other', label: 'Other', match: (fmts) => fmts.some((f) => !['glb', 'gltf', 'blend', 'stl', '3mf', 'amf', 'fbx', 'obj'].includes(f)) },
];

function formatPillLabel(fmt) {
  return fmt === 'blend' ? 'BLEND' : fmt.toUpperCase();
}

function formatPillClass(fmt) {
  if (fmt === 'glb' || fmt === 'gltf') return 'glb';
  if (fmt === 'blend') return 'blend';
  if (fmt === 'stl' || fmt === '3mf' || fmt === 'amf') return 'print';
  if (fmt === 'fbx') return 'fbx';
  return 'other';
}

function albumCard({
  href, name, crumbs = [], count, size, cover, all = false, fallback = null,
  formats = [], tags = [], pinned = false, hidden = false, coverName = null,
  onPin = null, onInspect = null,
}) {
  const art = h('div.art.album-art.model-art', { class: all ? 'all-photos' : undefined },
    cover ? coverImage(cover, fallback) : h('span.model-format', icon('cube')),
    all ? h('span.album-badge', icon('grid'), 'All') : null,
  );
  let pinBtn = null;
  if (onPin) {
    pinBtn = h('button.model-card-pin', {
      type: 'button',
      'aria-pressed': String(!!pinned),
      'aria-label': pinned ? `Unpin ${name}` : `Pin ${name}`,
      title: pinned ? 'Unpin folder' : 'Pin folder',
      onclick(e) {
        e.preventDefault();
        e.stopPropagation();
        onPin();
      },
    }, pinned ? '★' : '☆');
    art.append(pinBtn);
  }
  if (onInspect) {
    art.append(h('button.model-card-inspect', {
      type: 'button',
      'aria-label': `Inspect ${name}`,
      title: 'Inspect files, tags & cover',
      onclick(e) {
        e.preventDefault();
        e.stopPropagation();
        onInspect();
      },
    }, icon('info')));
  }
  const crumbsEl = crumbs.length ? h('div.card-meta.crumbs', crumbs.join(' › ')) : null;
  const coverEl = !all && coverName ? h('div.card-meta.model-cover-name', coverName) : null;
  const pillRow = !all && (formats.length || tags.length)
    ? h('div.model-pills',
        ...formats.slice(0, 4).map((f) => h('span.model-pill', { class: formatPillClass(f) }, formatPillLabel(f))),
        ...tags.slice(0, 3).map((t) => h('span.model-pill.tag', `#${t}`)),
      )
    : null;
  const metaEl = h('div.card-meta', `${modelCount(count)} · ${bytes(size)}`);
  const card = h('a.card.album-card', { href, class: hidden ? 'is-hidden-album' : undefined },
    art,
    h('div.card-title', name),
    crumbsEl,
    coverEl,
    pillRow,
    metaEl,
  );
  card._sync = (a, subCrumbs = a.crumbs) => {
    card.classList.toggle('is-hidden-album', !!a.hidden);
    if (pinBtn) {
      pinBtn.setAttribute('aria-pressed', String(!!a.pinned));
      pinBtn.setAttribute('aria-label', a.pinned ? `Unpin ${a.name}` : `Pin ${a.name}`);
      pinBtn.title = a.pinned ? 'Unpin folder' : 'Pin folder';
      pinBtn.textContent = a.pinned ? '★' : '☆';
    }
    if (crumbsEl) {
      crumbsEl.textContent = (subCrumbs ?? []).join(' › ');
      crumbsEl.hidden = !(subCrumbs ?? []).length;
    }
    if (coverEl) {
      coverEl.textContent = a.coverName ?? '';
      coverEl.hidden = !a.coverName;
    }
    if (pillRow) {
      const nextTags = a.tags ?? [];
      const nextFmts = a.formats ?? [];
      pillRow.replaceChildren(
        ...nextFmts.slice(0, 4).map((f) => h('span.model-pill', { class: formatPillClass(f) }, formatPillLabel(f))),
        ...nextTags.slice(0, 3).map((t) => h('span.model-pill.tag', `#${t}`)),
      );
      pillRow.hidden = !nextFmts.length && !nextTags.length;
    }
    metaEl.textContent = `${modelCount(a.count)} · ${bytes(a.size)}`;
  };
  card._setCover = (newSrc, nextFallback) => {
    const old = art.querySelector('img, span.model-format');
    const fresh = newSrc ? coverImage(newSrc, nextFallback) : h('span.model-format', icon('cube'));
    if (old) old.replaceWith(fresh);
    else art.prepend(fresh);
  };
  return card;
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
  name: { label: 'Name', compare: (a, b) => byName(a.name, b.name) },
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

/** A 3D models library: Projects tree, flat Assets grid, or Smart Shelves, plus live filters and quick inspector. */
export function modelsLibraryView(data) {
  const { library: lib, allModels, albums } = data;
  const el = h('div.models-org');
  if (!allModels.count) {
    fill(el, hiddenNote(lib), lockedNote({ context: 'library' }), h('div.page-head', h('h1', lib.name), hideButton(lib)), emptyState('This library has no 3D models yet',
      lib.lastScanAt ? 'No 3D model files were found in its folders.' : 'The first scan has not finished yet. A whole-computer search can take a while.',
      h('a.btn', { href: '#/settings/libraries' }, 'Check library folders')));
    return { el };
  }

  const sortKey = `albumSort.${lib.id}`;
  const viewKey = `modelOrgView.${lib.id}`;
  const helperKey = `modelHideHelpers.${lib.id}`;
  let sort = ALBUM_SORTS[store.get(sortKey, 'name')] ? store.get(sortKey, 'name') : 'name';
  let view = ['projects', 'assets', 'shelves'].includes(store.get(viewKey, 'projects')) ? store.get(viewKey, 'projects') : 'projects';
  let format = 'all';
  let pinnedOnly = false;
  let hideHelpers = Boolean(store.get(helperKey, false));
  let showHidden = false;
  let drillKey = null;
  let inspectedId = null;
  let filterTimer = 0;

  const makeFallback = (scope, scopeId, n) => (n > 1 ? { scope, scopeId, count: n, tried: new Set(), candidates: null, loading: false } : null);
  const allCard = albumCard({ href: `#/models/${lib.id}`, name: 'All Models', all: true, fallback: makeFallback('all', lib.id, allModels.count), ...allModels });

  const albumEntries = albums.map((a) => {
    const project = projectOf(a);
    const entry = {
      a,
      project,
      search: '',
      node: null,
    };
    entry.refreshSearch = () => {
      entry.search = [a.name, ...a.crumbs, project?.name ?? '', a.coverName ?? '', ...(a.formats ?? []), ...(a.tags ?? [])].join(' ').toLowerCase();
    };
    entry.refreshSearch();
    return entry;
  });

  // Build album cards lazily so collapsed projects and offscreen albums don't create DOM or trigger cover fetches.
  const nodeFor = (entry) => {
    if (!entry.node) {
      entry.node = albumCard({
        href: `#/album/${entry.a.id}`,
        fallback: makeFallback('album', entry.a.id, entry.a.count),
        ...entry.a,
        onPin: () => void togglePin(entry),
        onInspect: () => {
          inspectedId = inspectedId === entry.a.id ? null : entry.a.id;
          renderInspector();
        },
      });
    }
    return entry.node;
  };

  // Determine whether project grouping is meaningful (at least one folder has parent breadcrumbs).
  const hasHierarchy = albumEntries.some((e) => e.project !== null);
  // Pre-expand all projects when the library is small, or top 3 largest projects when large.
  const openProjects = new Set();
  if (hasHierarchy) {
    const bySize = new Map();
    for (const e of albumEntries) {
      const k = e.project?.key ?? '__root__';
      bySize.set(k, (bySize.get(k) ?? 0) + (e.a.size ?? 0));
    }
    const keys = [...bySize.entries()].sort((x, y) => y[1] - x[1]).map(([k]) => k);
    const initialOpen = albums.length <= 24 ? keys : keys.slice(0, 3);
    for (const k of initialOpen) openProjects.add(k);
  }

  async function togglePin(entry) {
    const next = !entry.a.pinned;
    try {
      await api(`/api/albums/${entry.a.id}/pin`, { method: 'PUT', body: { pinned: next } });
      entry.a.pinned = next;
      entry.node?._sync(entry.a, view === 'projects' && hasHierarchy ? entry.project?.subCrumbs : entry.a.crumbs);
      toast(next ? `Pinned ${entry.a.name}` : `Unpinned ${entry.a.name}`);
      draw();
      if (inspectedId === entry.a.id) renderInspector();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function toggleHidden(entry) {
    const next = !entry.a.hidden;
    try {
      await api(`/api/albums/${entry.a.id}/hidden`, { method: 'PUT', body: { hidden: next } });
      entry.a.hidden = next;
      entry.node?._sync(entry.a, view === 'projects' && hasHierarchy ? entry.project?.subCrumbs : entry.a.crumbs);
      toast(next ? `Muted ${entry.a.name}` : `Restored ${entry.a.name}`);
      draw();
      if (inspectedId === entry.a.id) renderInspector();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function saveTags(entry, nextTags) {
    try {
      const res = await api(`/api/albums/${entry.a.id}/tags`, { method: 'PUT', body: { tags: nextTags } });
      entry.a.tags = res.tags;
      entry.refreshSearch();
      entry.node?._sync(entry.a, view === 'projects' && hasHierarchy ? entry.project?.subCrumbs : entry.a.crumbs);
      draw();
      if (inspectedId === entry.a.id) renderInspector();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function setCover(entry, model) {
    try {
      await api(`/api/albums/${entry.a.id}/cover`, { method: 'PUT', body: { modelId: model ? model.id : null } });
      const fresh = await api(`/api/albums/${entry.a.id}?limit=1`);
      Object.assign(entry.a, fresh.album);
      entry.refreshSearch();
      entry.node?._setCover(entry.a.cover, makeFallback('album', entry.a.id, entry.a.count));
      entry.node?._sync(entry.a, view === 'projects' && hasHierarchy ? entry.project?.subCrumbs : entry.a.crumbs);
      toast(model ? `Cover set to ${model.name}` : 'Cover reset to automatic');
      if (inspectedId === entry.a.id) renderInspector();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // Controls
  const select = h('select', { 'aria-label': 'Sort folders', onchange() {
    sort = select.value;
    store.set(sortKey, sort);
    draw();
  } }, Object.entries(ALBUM_SORTS).map(([key, s]) => h('option', { value: key, selected: key === sort }, s.label)));

  const filter = h('input', {
    type: 'search',
    placeholder: 'Filter folders, projects, tags',
    'aria-label': `Filter folders in ${lib.name}`,
    enterKeyHint: 'search',
    oninput() {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(draw, 120);
    },
  });

  const viewButtons = [
    ['projects', 'Projects'],
    ['assets', 'Assets'],
    ['shelves', 'Smart Shelves'],
  ].map(([key, label]) => h('button', {
    type: 'button',
    'aria-pressed': String(view === key),
    onclick() {
      view = key;
      if (view !== 'projects') drillKey = null;
      store.set(viewKey, view);
      syncControls();
      draw();
    },
  }, label));
  const viewSwitch = h('div.segment.model-view-switch', { role: 'group', 'aria-label': 'Organization view' }, ...viewButtons);

  // Only show format chips that exist in this library (plus All).
  const libFormats = new Set(albums.flatMap((a) => a.formats ?? []));
  const activeFormatGroups = FORMAT_GROUPS.filter((g) => g.key === 'all' || g.match([...libFormats]));
  const fmtButtons = activeFormatGroups.map((g) => h('button.model-chip', {
    type: 'button',
    'data-fmt': g.key,
    'aria-pressed': String(format === g.key),
    onclick() {
      format = g.key;
      syncControls();
      draw();
    },
  }, g.label));
  const pinChip = h('button.model-chip', {
    type: 'button',
    'aria-pressed': String(pinnedOnly),
    onclick() {
      pinnedOnly = !pinnedOnly;
      syncControls();
      draw();
    },
  }, '★ Pinned');
  const helperChip = h('button.model-chip', {
    type: 'button',
    'aria-pressed': String(hideHelpers),
    onclick() {
      hideHelpers = !hideHelpers;
      store.set(helperKey, hideHelpers);
      syncControls();
      draw();
    },
  }, 'Hide helpers');
  const hiddenChip = h('button.model-chip', {
    type: 'button',
    'aria-pressed': String(showHidden),
    hidden: true,
    onclick() {
      showHidden = !showHidden;
      syncControls();
      draw();
    },
  });
  const filterStrip = h('div.model-filter-bar', viewSwitch, h('div.model-chips', ...fmtButtons, pinChip, helperChip, hiddenChip));

  const crumbBar = h('div.model-crumb-bar', { hidden: true });
  const workspace = h('div.model-workspace');
  const content = h('div.model-workspace-main');
  const list = longList(content, () => requeueCovers(content));
  const inspectorHost = h('aside.model-inspector', { hidden: true, 'aria-label': 'Folder inspector' });
  workspace.append(content, inspectorHost);

  const count = h('div.sub');
  const noMatches = h('p.muted', 'No folders match.');

  function syncControls() {
    viewButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(['projects', 'assets', 'shelves'][i] === view)));
    fmtButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.fmt === format)));
    pinChip.setAttribute('aria-pressed', String(pinnedOnly));
    helperChip.setAttribute('aria-pressed', String(hideHelpers));
    const hiddenTotal = albumEntries.filter((e) => e.a.hidden).length;
    hiddenChip.hidden = hiddenTotal === 0;
    hiddenChip.textContent = showHidden ? `Showing ${hiddenTotal} muted` : `Muted (${hiddenTotal})`;
    hiddenChip.setAttribute('aria-pressed', String(showHidden));
  }

  // Inspector state & rendering
  const inspectorFilesCache = new Map();
  let inspectorSeq = 0;
  let inspectorCollapsed = Boolean(store.get('col.models.right', false));

  function setInspectorCollapsed(next) {
    inspectorCollapsed = Boolean(next);
    store.set('col.models.right', inspectorCollapsed);
    workspace.classList.toggle('right-collapsed', inspectorCollapsed);
    inspectorHost.classList.toggle('is-collapsed', inspectorCollapsed);
    inspectorHost.dataset.collapsed = inspectorCollapsed ? 'true' : 'false';
  }

  function renderInspector() {
    const entry = albumEntries.find((e) => e.a.id === inspectedId);
    for (const e of albumEntries) e.node?.classList.toggle('is-inspected', e.a.id === inspectedId);
    if (!entry) {
      inspectorHost.hidden = true;
      workspace.classList.remove('has-inspector', 'right-collapsed');
      inspectorHost.replaceChildren();
      return;
    }
    const a = entry.a;
    inspectorHost.hidden = false;
    workspace.classList.add('has-inspector');
    workspace.classList.toggle('right-collapsed', inspectorCollapsed);
    inspectorHost.classList.toggle('is-collapsed', inspectorCollapsed);
    inspectorHost.dataset.collapsed = inspectorCollapsed ? 'true' : 'false';
    const seq = ++inspectorSeq;

    const preview = h('div.mi-preview', a.cover ? coverImage(a.cover, makeFallback('album', a.id, a.count)) : h('span.model-format', icon('cube')));
    const tagInput = h('input.mi-tag-input', {
      type: 'text',
      placeholder: 'Add tag…',
      maxLength: 32,
      'aria-label': 'Add tag',
      onkeydown(e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          const val = tagInput.value.trim();
          if (val) {
            tagInput.value = '';
            void saveTags(entry, [...(a.tags ?? []), val]);
          }
        }
      },
    });
    const tagsEl = h('div.mi-tags',
      ...(a.tags ?? []).map((t) => h('span.model-pill.tag', `#${t}`, h('button', {
        type: 'button',
        'aria-label': `Remove tag ${t}`,
        onclick: () => void saveTags(entry, (a.tags ?? []).filter((x) => x !== t)),
      }, '×'))),
      tagInput,
    );

    const filesBox = h('div.mi-files', h('p.muted.small', 'Loading files…'));
    const toggle = createColumnToggle({
      side: 'right',
      label: 'folder inspector',
      collapsed: inspectorCollapsed,
      onToggle: () => {
        setInspectorCollapsed(!inspectorCollapsed);
        toggle.sync(inspectorCollapsed);
      },
    });
    const railBtn = h('button.u-col-rail-btn', {
      type: 'button',
      'aria-label': 'Expand Folder Inspector',
      title: 'Expand Folder Inspector',
      onclick: () => {
        setInspectorCollapsed(false);
        toggle.sync(false);
      },
    }, icon('chevronsLeft'), h('span.u-col-rail-ico', icon('cube')), h('span.u-col-rail-label', 'Inspector'));

    const bodyEl = h('div.u-col-body.mi-body',
      h('div.mi-head',
        h('div', h('h2', a.name), a.crumbs.length ? h('div.sub.crumbs', a.crumbs.join(' › ')) : null),
        h('button.btn.ghost.small', { type: 'button', 'aria-label': 'Close inspector', onclick: () => { inspectedId = null; renderInspector(); } }, icon('close')),
      ),
      preview,
      h('div.mi-actions',
        h('a.btn.primary.small', { href: `#/album/${a.id}` }, 'Open folder'),
        a.coverModelId ? h('a.btn.small', { href: `#/model/${a.coverModelId}?in=album` }, 'View 3D') : null,
        h('button.btn.small', { type: 'button', onclick: () => void togglePin(entry) }, a.pinned ? '★ Pinned' : '☆ Pin'),
        h('button.btn.small', { type: 'button', onclick: () => void toggleHidden(entry) }, a.hidden ? 'Restore folder' : 'Mute folder'),
      ),
      h('div.mi-section', h('div.mi-label', 'Tags'), tagsEl),
      h('div.mi-section',
        h('div.mi-label-row',
          h('div.mi-label', `Files (${a.count} · ${bytes(a.size)})`),
          a.coverOverride ? h('button.mi-reset', { type: 'button', onclick: () => void setCover(entry, null) }, 'Reset auto cover') : null,
        ),
        filesBox,
      ),
    );

    inspectorHost.replaceChildren(
      h('div.u-col-head', toggle.el, h('span.u-col-title', icon('cube'), h('span', 'Inspector'))),
      railBtn,
      bodyEl,
    );

    const loadFiles = async () => {
      let models = inspectorFilesCache.get(a.id);
      if (!models) {
        try {
          const page = await api(`/api/albums/${a.id}?offset=0&limit=100&sort=size&order=desc`);
          models = page.models ?? [];
          inspectorFilesCache.set(a.id, models);
        } catch {
          if (seq === inspectorSeq) filesBox.replaceChildren(h('p.muted.small', 'Could not load files.'));
          return;
        }
      }
      if (seq !== inspectorSeq) return;
      const hasMain = models.some((m) => m.size >= HELPER_MAX_BYTES);
      const mainFiles = hasMain ? models.filter((m) => m.size >= HELPER_MAX_BYTES) : models;
      const helperFiles = hasMain ? models.filter((m) => m.size < HELPER_MAX_BYTES) : [];
      let showHelpers = false;

      const renderFileRow = (m) => {
        const isCover = a.coverModelId === m.id;
        return h('div.mi-file', { class: isCover ? 'is-cover' : undefined },
          h('a.mi-file-info', { href: `#/model/${m.id}?in=album` },
            h('span.mi-file-name', m.name),
            h('span.mi-file-meta', `${formatName(m.format)} · ${bytes(m.size)}`),
          ),
          isCover
            ? h('span.mi-cover-badge', '★ Cover')
            : h('button.btn.small.ghost', { type: 'button', onclick: () => void setCover(entry, m) }, 'Use cover'),
        );
      };

      const paintFiles = () => {
        const rows = (showHelpers ? models : mainFiles).map(renderFileRow);
        if (helperFiles.length) {
          rows.push(h('button.mi-helper-toggle', {
            type: 'button',
            onclick() {
              showHelpers = !showHelpers;
              paintFiles();
            },
          }, `${showHelpers ? '▾ Hide' : '▸ Show'} ${helperFiles.length} tiny helper mesh${helperFiles.length === 1 ? '' : 'es'} (< 100 KB)`));
        }
        filesBox.replaceChildren(...rows);
      };
      paintFiles();
    };
    void loadFiles();
  }

  const draw = () => {
    syncControls();
    const term = filter.value.trim().toLowerCase();
    const fmtGroup = FORMAT_GROUPS.find((g) => g.key === format) ?? FORMAT_GROUPS[0];
    const filtering = Boolean(term || format !== 'all' || pinnedOnly || hideHelpers || drillKey);

    const shown = albumEntries
      .filter((e) => {
        if (!showHidden && e.a.hidden) return false;
        if (pinnedOnly && !e.a.pinned) return false;
        if (hideHelpers && e.a.maxSize !== undefined && e.a.maxSize < HELPER_MAX_BYTES) return false;
        if (format !== 'all' && !fmtGroup.match(e.a.formats ?? [])) return false;
        if (drillKey && (e.project?.key ?? '__root__') !== drillKey) return false;
        if (term && !e.search.includes(term)) return false;
        return true;
      })
      .sort((x, y) => ALBUM_SORTS[sort].compare(x.a, y.a));

    const visibleTotal = albumEntries.filter((e) => showHidden || !e.a.hidden).length;
    count.textContent = `${modelCount(allModels.count)} in ${visibleTotal.toLocaleString()} folder${visibleTotal === 1 ? '' : 's'}`;

    // Breadcrumb bar when focused on a single project
    if (drillKey && view === 'projects') {
      const sample = albumEntries.find((e) => (e.project?.key ?? '__root__') === drillKey);
      crumbBar.hidden = false;
      crumbBar.replaceChildren(
        h('div.model-crumb-nav',
          h('button.btn.ghost.small', { type: 'button', onclick: () => { drillKey = null; draw(); } }, icon('back'), 'All Projects'),
          h('strong', sample?.project?.name ?? 'Top-level folders'),
          sample?.project?.path ? h('span.muted.small', sample.project.path) : null,
        ),
        h('span.muted.small', `${shown.length} folder${shown.length === 1 ? '' : 's'}`),
      );
    } else {
      crumbBar.hidden = true;
    }

    if (view === 'shelves') {
      const shelves = [
        { title: '★ Pinned folders', items: shown.filter((e) => e.a.pinned) },
        { title: 'Game-ready (GLB / glTF / FBX)', items: shown.filter((e) => (e.a.formats ?? []).some((f) => ['glb', 'gltf', 'fbx'].includes(f))) },
        { title: '3D printing (STL / 3MF / AMF)', items: shown.filter((e) => (e.a.formats ?? []).some((f) => ['stl', '3mf', 'amf'].includes(f))) },
        { title: 'Blender sources (.blend)', items: shown.filter((e) => (e.a.formats ?? []).includes('blend')) },
        { title: 'Large folders (100 MB+)', items: shown.filter((e) => (e.a.size ?? 0) >= 100 * 1024 * 1024) },
      ].filter((s) => s.items.length);

      if (!shelves.length) {
        list.show([{ el: noMatches }]);
      } else {
        // Clone lightweight wrappers only when an album appears in multiple shelves; reuse primary node on first occurrence.
        const used = new Set();
        const card = (e) => {
          if (!used.has(e.a.id)) {
            used.add(e.a.id);
            const n = nodeFor(e);
            n._sync(e.a, e.a.crumbs);
            return n;
          }
          return albumCard({
            href: `#/album/${e.a.id}`,
            fallback: makeFallback('album', e.a.id, e.a.count),
            ...e.a,
            onPin: () => void togglePin(e),
            onInspect: () => { inspectedId = inspectedId === e.a.id ? null : e.a.id; renderInspector(); },
          });
        };
        list.show(shelves.map((s) => {
          const body = h('div.grid.album-grid');
          const head = h('div.model-shelf-head', h('h2', s.title), h('span.muted.small', `${s.items.length} folder${s.items.length === 1 ? '' : 's'}`));
          return { el: h('section.model-shelf', head, body), body, items: s.items, card };
        }));
      }
      return;
    }

    if (view === 'projects' && hasHierarchy && !drillKey) {
      const groups = new Map();
      for (const e of shown) {
        const key = e.project?.key ?? '__root__';
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            name: e.project?.name ?? 'Top-level folders',
            path: e.project?.path ?? '',
            entries: [],
            size: 0,
            count: 0,
            formats: new Set(),
          });
        }
        const g = groups.get(key);
        g.entries.push(e);
        g.size += e.a.size ?? 0;
        g.count += e.a.count;
        for (const f of e.a.formats ?? []) g.formats.add(f);
      }
      const orderedGroups = [...groups.values()].sort((a, b) => {
        if (sort === 'size') return b.size - a.size;
        if (sort === 'count') return b.count - a.count;
        if (sort === 'newest') {
          const al = Math.max(...a.entries.map((e) => e.a.lastShotAt ?? 0));
          const bl = Math.max(...b.entries.map((e) => e.a.lastShotAt ?? 0));
          return bl - al;
        }
        return byName(a.name, b.name);
      });

      const sections = [];
      if (!filtering) {
        sections.push({ el: h('div.grid.album-grid.model-all-row', allCard) });
      }
      if (!orderedGroups.length) {
        sections.push({ el: noMatches });
      } else {
        const card = (e) => {
          const n = nodeFor(e);
          n._sync(e.a, e.project?.subCrumbs ?? []);
          return n;
        };
        for (const g of orderedGroups) {
          const isOpen = openProjects.has(g.key) || Boolean(term);
          const head = h('div.model-project-head',
            h('button.model-project-toggle', {
              type: 'button',
              'aria-expanded': String(isOpen),
              onclick() {
                if (openProjects.has(g.key)) openProjects.delete(g.key);
                else openProjects.add(g.key);
                draw();
              },
            },
              h('span.model-chev', isOpen ? '▾' : '▸'),
              h('span.model-project-title', g.name),
              g.path && g.path !== g.name ? h('span.model-project-path', g.path) : null,
            ),
            h('div.model-project-meta',
              ...(!isOpen ? [...g.formats].sort().slice(0, 4).map((f) => h('span.model-pill', { class: formatPillClass(f) }, formatPillLabel(f))) : []),
              h('span.muted.small', `${g.entries.length} folder${g.entries.length === 1 ? '' : 's'} · ${modelCount(g.count)} · ${bytes(g.size)}`),
              h('button.btn.ghost.small', { type: 'button', onclick: () => { drillKey = g.key; draw(); } }, 'Focus →'),
            ),
          );
          const body = isOpen ? h('div.grid.album-grid.model-project-body') : null;
          const el = h('section.model-project', { class: isOpen ? 'is-open' : undefined }, head, body);
          sections.push({ el, body, items: isOpen ? g.entries : [], card });
        }
      }
      list.show(sections);
      return;
    }

    // Flat Assets grid (also used when a library has no nested project folders or when focused on one project).
    const grid = h('div.grid.album-grid');
    const items = filtering ? shown : [allCard, ...shown];
    if (filtering && !shown.length) items.push(noMatches);
    const card = (item) => {
      if (item === allCard || item === noMatches) return item;
      const n = nodeFor(item);
      n._sync(item.a, drillKey ? (item.project?.subCrumbs ?? []) : item.a.crumbs);
      return n;
    };
    list.show([{ el: grid, body: grid, items, card }]);
  };

  draw();
  fill(el,
    hiddenNote(lib),
    lockedNote({ context: 'library' }),
    h('div.page-head', h('div', h('h1', lib.name), count), h('div.toolbar', h('label.search-field.compact', icon('search'), filter), select, hideButton(lib))),
    filterStrip,
    crumbBar,
    workspace,
  );
  return { el, reach: list.reach, cleanup: () => { clearTimeout(filterTimer); list.stop(); } };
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
  const albumActions = [];
  if (scope === 'album') {
    let isPinned = Boolean(first.album.pinned);
    const pinBtn = h('button.btn.ghost.small', {
      type: 'button',
      'aria-pressed': String(isPinned),
      async onclick() {
        try {
          await api(`/api/albums/${id}/pin`, { method: 'PUT', body: { pinned: !isPinned } });
          isPinned = !isPinned;
          pinBtn.setAttribute('aria-pressed', String(isPinned));
          pinBtn.textContent = isPinned ? '★ Pinned' : '☆ Pin';
          toast(isPinned ? 'Pinned folder' : 'Unpinned folder');
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    }, isPinned ? '★ Pinned' : '☆ Pin');
    let isHidden = Boolean(first.album.hidden);
    const muteBtn = h('button.btn.ghost.small', {
      type: 'button',
      'aria-pressed': String(isHidden),
      async onclick() {
        try {
          await api(`/api/albums/${id}/hidden`, { method: 'PUT', body: { hidden: !isHidden } });
          isHidden = !isHidden;
          muteBtn.setAttribute('aria-pressed', String(isHidden));
          muteBtn.textContent = isHidden ? 'Restore folder' : 'Mute folder';
          toast(isHidden ? 'Folder muted from default view' : 'Folder restored');
        } catch (err) {
          toast(err.message, 'error');
        }
      },
    }, isHidden ? 'Restore folder' : 'Mute folder');
    albumActions.push(pinBtn, muteBtn, lockButton({ album: id }, 'folder'));
  }
  el.append(h('div.page-head',
    h('div',
      h('a.btn.ghost.small.back-link', { href: `#/library/${back}` }, icon('back'), scope === 'all' ? first.library.name : 'Folders'),
      h('h1', title),
      crumbs,
      h('div.sub', modelCount(first.total))),
    h('div.toolbar', first.total ? [sortBy, order, tileSizePicker(el, 'modelTiles')] : null, ...albumActions),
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
    ['Bones', stats?.bones ? n(stats.bones) : null],
    ['Size', dims ? `${dims} (model units)` : null],
    ['Folder', m.albumName],
    ['Location', m.path ?? null],
  ].filter(([, v]) => v);
}
