// The full-screen photo viewer. It opens over the album page, like the player, so Back returns to the same place
// in the grid. Moving to another photo replaces the history entry, so Back always closes the viewer.
import { api, h, icon } from './lib.js';
import { canGoBack, go } from './nav.js';
import { photoFacts } from './photos.js';

/** Controls fade after this long without a pointer moving or a key being pressed. */
const IDLE_MS = 3000;
const MAX_ZOOM = 8;

let v = null;

function build() {
  const img = h('img.pv-img', { alt: '', draggable: false });
  const stage = h('div.pv-stage', img);
  const name = h('div.pv-name');
  const position = h('div.pv-position');
  const close = h('button.pv-btn', { type: 'button', 'aria-label': 'Close photo', title: 'Close (Esc)' }, icon('close'));
  const infoBtn = h('button.pv-btn', { type: 'button', 'aria-label': 'Photo details', title: 'Details (I)', 'aria-pressed': 'false' }, icon('info'));
  const editBtn = h('button.pv-btn', { type: 'button', 'aria-label': 'Edit in Photo Studio', title: 'Edit in Photo Studio (E)' }, icon('edit'));
  const download = h('a.pv-btn', { 'aria-label': 'Download original', title: 'Download original', download: '' }, icon('download'));
  const prev = h('button.pv-btn.pv-side.pv-prev', { type: 'button', 'aria-label': 'Previous photo', title: 'Previous (←)' }, icon('left'));
  const next = h('button.pv-btn.pv-side.pv-next', { type: 'button', 'aria-label': 'Next photo', title: 'Next (→)' }, icon('right'));
  const info = h('aside.pv-info', { hidden: true, 'aria-label': 'Photo details' });
  const status = h('div.pv-status', { role: 'status' });
  const fit = h('button', { type: 'button', 'aria-label': 'Fit to window', title: 'Fit to window (0)', onclick: () => resetZoom(s) }, 'Fit');
  const zoom = h('div.pv-zoom', { role: 'group', 'aria-label': 'Zoom' },
    h('button', { type: 'button', 'aria-label': 'Zoom out', onclick: () => zoomAt(s, s.zoom / 1.5) }, '−'),
    fit,
    h('button', { type: 'button', 'aria-label': 'Zoom in', onclick: () => zoomAt(s, s.zoom * 1.5) }, '+'));
  const el = h('div.photo-viewer', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Photo viewer', tabIndex: -1 },
    stage,
    h('div.pv-top', close, h('div.pv-title', name, position), h('div.pv-actions', infoBtn, editBtn, download)),
    prev, next, zoom, info, status,
  );
  const s = {
    el, stage, img, fit, name, position, close, editBtn, infoBtn, download, prev, next, info, status,
    photo: null, scope: 'album', seq: 0, returnFocus: null, idleTimer: 0,
    zoom: 1, x: 0, y: 0, pointers: new Map(), gesture: null,
  };

  close.addEventListener('click', () => leave(s));
  editBtn.addEventListener('click', () => {
    if (!s.photo) return;
    go(`/studio/photo?photoId=${s.photo.id}`);
  });
  prev.addEventListener('click', () => step(s, -1));
  next.addEventListener('click', () => step(s, 1));
  infoBtn.addEventListener('click', () => toggleInfo(s));
  el.addEventListener('keydown', (e) => onKey(s, e));
  el.addEventListener('pointermove', () => wake(s));
  stage.addEventListener('dblclick', (e) => toggleZoom(s, e.clientX, e.clientY));
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(s, s.zoom * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });
  stage.addEventListener('pointerdown', (e) => pointerDown(s, e));
  stage.addEventListener('pointermove', (e) => pointerMove(s, e));
  stage.addEventListener('pointerup', (e) => pointerUp(s, e));
  stage.addEventListener('pointercancel', (e) => pointerUp(s, e, true));
  return s;
}

/** Shows photo `id`, opening the viewer if it is closed. `scope` is 'album' or 'all'. */
export async function showPhoto(id, query) {
  const scope = query.get('in') === 'all' ? 'all' : 'album';
  if (!v) {
    v = build();
    v.returnFocus = document.activeElement;
    document.body.append(v.el);
    document.documentElement.classList.add('photo-open');
    v.el.focus();
  }
  const s = v;
  const seq = ++s.seq;
  s.scope = scope;
  wake(s);
  let photo;
  try {
    photo = await api(`/api/photos/${id}?in=${scope}`);
  } catch (err) {
    if (seq !== s.seq) return;
    s.status.textContent = err.message;
    s.img.removeAttribute('src');
    return;
  }
  if (seq !== s.seq || v !== s) return;
  s.photo = photo;
  s.status.textContent = '';
  s.name.textContent = photo.name;
  s.position.textContent = `${(photo.index + 1).toLocaleString()} of ${photo.total.toLocaleString()}`;
  s.prev.hidden = photo.previous === null;
  s.next.hidden = photo.next === null;
  s.download.href = `/api/photos/${photo.id}/full?download=1`;
  drawInfo(s);
  resetZoom(s);

  // The medium thumbnail first, which is quick; then the full picture when it has arrived.
  // Versioned by mtime when present so stepped photos hit the browser cache (max-age=604800).
  const mediumUrl = (photoId, mtime) => `/api/photos/${photoId}/thumb?size=m${mtime != null ? `&v=${mtime}` : ''}`;
  const medium = mediumUrl(photo.id, photo.mtime);
  s.img.classList.remove('pv-full');
  s.img.src = medium;
  s.img.alt = photo.name;
  const full = new Image();
  full.decoding = 'async';
  full.onload = () => {
    if (seq !== s.seq) return;
    s.img.src = photo.full;
    s.img.classList.add('pv-full');
  };
  full.onerror = () => {
    if (seq === s.seq && s.img.naturalWidth === 0) s.status.textContent = 'This picture’s format can’t be shown here.';
  };
  full.src = photo.full;

  // Neighbours load in the background, so stepping through feels instant.
  if (photo.next !== null) new Image().src = mediumUrl(photo.next, photo.nextMtime);
  if (photo.previous !== null) new Image().src = mediumUrl(photo.previous, photo.previousMtime);
}

/** Removes the viewer. Called whenever the app shows any page that isn't a photo. */
export function closePhotoViewer() {
  if (!v) return;
  const s = v;
  v = null;
  s.seq++;
  clearTimeout(s.idleTimer);
  s.el.remove();
  document.documentElement.classList.remove('photo-open');
  // Back to the tile of the photo last shown, or wherever focus was.
  const tile = s.photo && document.querySelector(`[data-photo="${s.photo.id}"]`);
  const target = tile ?? (s.returnFocus?.isConnected ? s.returnFocus : null);
  target?.focus({ preventScroll: !tile });
  if (tile) tile.scrollIntoView({ block: 'nearest' });
}

export function isPhotoViewerOpen() {
  return !!v;
}

function leave(s) {
  if (canGoBack()) history.back();
  else go(s.photo ? (s.scope === 'all' ? `/photos/${s.photo.libraryId}` : `/album/${s.photo.albumId}`) : '/', { replace: true });
}

function step(s, dir) {
  const target = dir < 0 ? s.photo?.previous : s.photo?.next;
  if (target === null || target === undefined) return;
  go(`/photo/${target}?in=${s.scope}`, { replace: true });
}

function toggleInfo(s) {
  s.info.hidden = !s.info.hidden;
  s.infoBtn.setAttribute('aria-pressed', String(!s.info.hidden));
  s.el.classList.toggle('pv-with-info', !s.info.hidden);
}

function drawInfo(s) {
  s.info.replaceChildren(h('h2', 'Details'), h('dl', photoFacts(s.photo).flatMap(([k, val]) => [h('dt', k), h('dd', val)])));
}

function onKey(s, e) {
  wake(s);
  if (e.key === 'Escape') {
    e.preventDefault();
    if (s.zoom > 1) resetZoom(s);
    else leave(s);
  } else if (e.key === 'ArrowLeft' && s.zoom === 1) {
    e.preventDefault();
    step(s, -1);
  } else if (e.key === 'ArrowRight' && s.zoom === 1) {
    e.preventDefault();
    step(s, 1);
  } else if ((e.key === 'i' || e.key === 'I') && !e.ctrlKey && !e.metaKey) {
    toggleInfo(s);
  } else if ((e.key === 'e' || e.key === 'E') && !e.ctrlKey && !e.metaKey && s.photo) {
    e.preventDefault();
    go(`/studio/photo?photoId=${s.photo.id}`);
  } else if (e.key === '+' || e.key === '=') {
    zoomAt(s, s.zoom * 1.5);
  } else if (e.key === '-') {
    zoomAt(s, s.zoom / 1.5);
  } else if (e.key === '0') {
    resetZoom(s);
  } else if (e.key === 'Tab') {
    // Keep focus inside the viewer while it is open.
    const items = [...s.el.querySelectorAll('button:not([hidden]), a[href]')].filter((x) => x.getClientRects().length);
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) {
      e.preventDefault();
      items.at(-1).focus();
    } else if (!e.shiftKey && i === items.length - 1) {
      e.preventDefault();
      items[0].focus();
    }
  }
}

function wake(s) {
  s.el.classList.remove('pv-idle');
  clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => {
    if (!s.el.matches(':focus-within') || document.activeElement === s.el) s.el.classList.add('pv-idle');
  }, IDLE_MS);
}

// ---- Zoom and pan ------------------------------------------------------------------------------

function apply(s) {
  s.fit.textContent = s.zoom === 1 ? 'Fit' : Math.round(s.zoom * 100) + '%';
  s.img.style.transform = s.zoom === 1 ? '' : `translate(${s.x}px, ${s.y}px) scale(${s.zoom})`;
  s.el.classList.toggle('pv-zoomed', s.zoom > 1);
}

function resetZoom(s) {
  s.zoom = 1;
  s.x = s.y = 0;
  apply(s);
}

/** Zoom to `zoom`, keeping the point under (cx, cy) still. */
function zoomAt(s, zoom, cx, cy) {
  const z = Math.min(MAX_ZOOM, Math.max(1, zoom));
  if (z === 1) return resetZoom(s);
  const box = s.stage.getBoundingClientRect();
  const px = (cx ?? box.left + box.width / 2) - (box.left + box.width / 2);
  const py = (cy ?? box.top + box.height / 2) - (box.top + box.height / 2);
  s.x = px - ((px - s.x) * z) / s.zoom;
  s.y = py - ((py - s.y) * z) / s.zoom;
  s.zoom = z;
  clampPan(s);
  apply(s);
}

/** Double-click or double-tap: the picture's real size (at least twice the fitted size), or back to fitted. */
function toggleZoom(s, cx, cy) {
  if (s.zoom > 1) return resetZoom(s);
  const shown = s.img.getBoundingClientRect().width || 1;
  const real = (s.photo?.width ?? s.img.naturalWidth) / shown;
  zoomAt(s, Math.max(2, Math.min(MAX_ZOOM, real)), cx, cy);
}

function clampPan(s) {
  const box = s.stage.getBoundingClientRect();
  const w = s.img.offsetWidth * s.zoom;
  const hgt = s.img.offsetHeight * s.zoom;
  const mx = Math.max(0, (w - box.width) / 2);
  const my = Math.max(0, (hgt - box.height) / 2);
  s.x = Math.min(mx, Math.max(-mx, s.x));
  s.y = Math.min(my, Math.max(-my, s.y));
}

function pointerDown(s, e) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  try {
    s.stage.setPointerCapture(e.pointerId);
  } catch {
    // The pointer is already gone; the gesture still works without capture.
  }
  s.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const pts = [...s.pointers.values()];
  if (pts.length === 2) {
    const [a, b] = pts;
    s.gesture = { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: s.zoom };
  } else if (pts.length === 1) {
    s.gesture = { kind: s.zoom > 1 ? 'pan' : 'swipe', sx: e.clientX, sy: e.clientY, x: s.x, y: s.y, at: performance.now() };
  }
}

function pointerMove(s, e) {
  if (!s.pointers.has(e.pointerId)) return;
  s.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const g = s.gesture;
  if (!g) return;
  if (g.kind === 'pinch') {
    const [a, b] = [...s.pointers.values()];
    if (!b) return;
    zoomAt(s, (g.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / g.dist, (a.x + b.x) / 2, (a.y + b.y) / 2);
  } else if (g.kind === 'pan') {
    s.x = g.x + e.clientX - g.sx;
    s.y = g.y + e.clientY - g.sy;
    clampPan(s);
    apply(s);
  } else {
    // Follow the finger a little, so a swipe feels connected to the picture.
    const dx = e.clientX - g.sx;
    const dy = Math.max(0, e.clientY - g.sy);
    s.img.style.transform = Math.abs(dx) > dy ? `translateX(${dx}px)` : `translateY(${dy}px)`;
    s.img.style.opacity = Math.abs(dx) > dy ? '' : String(Math.max(0.4, 1 - dy / 400));
  }
}

let lastTap = { at: 0, x: 0, y: 0 };

function pointerUp(s, e, cancelled = false) {
  if (!s.pointers.has(e.pointerId)) return;
  s.pointers.delete(e.pointerId);
  const g = s.gesture;
  if (s.pointers.size) {
    // One finger lifted from a pinch: carry on panning with the other.
    const [p] = s.pointers.values();
    s.gesture = { kind: s.zoom > 1 ? 'pan' : 'none', sx: p.x, sy: p.y, x: s.x, y: s.y };
    return;
  }
  s.gesture = null;
  if (!g || g.kind !== 'swipe') return;
  s.img.style.opacity = '';
  if (s.zoom === 1) s.img.style.transform = '';
  if (cancelled) return;
  const dx = e.clientX - g.sx;
  const dy = e.clientY - g.sy;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return step(s, dx < 0 ? 1 : -1);
  if (dy > 110 && dy > Math.abs(dx)) return leave(s);
  if (Math.abs(dx) < 10 && Math.abs(dy) < 10 && e.pointerType !== 'mouse') {
    // Touch double-tap zooms; a single tap shows or hides the controls.
    const now = performance.now();
    if (now - lastTap.at < 300 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
      lastTap.at = 0;
      toggleZoom(s, e.clientX, e.clientY);
    } else {
      lastTap = { at: now, x: e.clientX, y: e.clientY };
      s.el.classList.toggle('pv-idle');
    }
  }
}
