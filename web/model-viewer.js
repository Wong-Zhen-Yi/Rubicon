// The full-screen 3D model viewer. Like the photo viewer it opens over the folder page, so Back returns to the same
// place, and moving to another model replaces the history entry. Drag turns the model, right-drag or two fingers
// move it, the wheel or a pinch zooms.
import { announce, api, bytes, h, icon, toast } from './lib.js';
import { canGoBack, go } from './nav.js';
import { formatName, modelFacts, refreshModelThumb, resumeModelThumbs, thumbUrl, wantsAnimated } from './models.js';

const IDLE_MS = 3000;
/** On a phone or tablet, models bigger than this are loaded only when asked. */
const ASK_FIRST_BYTES = 100 * 1024 * 1024;
/** The same for GLB and Blender files, which arrive with smaller textures. */
const ASK_FIRST_LIGHT_BYTES = 300 * 1024 * 1024;

let v = null;

function build() {
  const canvas = h('canvas.mv-canvas', { 'aria-label': '3D model. Drag to turn it, scroll or pinch to zoom.', tabIndex: -1 });
  const stage = h('div.mv-stage', canvas);
  const name = h('div.pv-name');
  const position = h('div.pv-position');
  const btn = (label, title, glyph, extra = {}) => h('button.pv-btn', { type: 'button', 'aria-label': label, title, ...extra }, icon(glyph));
  const close = btn('Close model', 'Close (Esc)', 'close');
  const infoBtn = btn('Model details', 'Details (I)', 'info', { 'aria-pressed': 'false' });
  const rigBtn = btn('Armature and rigging', 'Show armature and rigging (B)', 'rig', { 'aria-pressed': 'false', hidden: true });
  const wireBtn = btn('Wireframe', 'Wireframe (W)', 'wire', { 'aria-pressed': 'false' });
  const resetBtn = btn('Reset view', 'Reset view (R)', 'recenter');
  wireBtn.append(h('span.mv-label', 'Wireframe'));
  resetBtn.append(h('span.mv-label', 'Reset view'));
  const playBtn = btn('Play animation', 'Play or pause (Space)', 'play', { hidden: true });
  const fullBtn = btn('Full-size textures', 'Full-size textures (T)', 'image', { 'aria-pressed': 'false', hidden: true });
  const clips = h('select', { 'aria-label': 'Animation', onchange: () => pickClip(s, Number(clips.value)) });
  const clipBar = h('div.mv-clips', { hidden: true }, clips);
  const download = h('a.pv-btn', { 'aria-label': 'Download model', title: 'Download model', download: '' }, icon('download'));
  const prev = h('button.pv-btn.pv-side.pv-prev', { type: 'button', 'aria-label': 'Previous model', title: 'Previous (←)' }, icon('left'));
  const next = h('button.pv-btn.pv-side.pv-next', { type: 'button', 'aria-label': 'Next model', title: 'Next (→)' }, icon('right'));
  const info = h('aside.pv-info', { hidden: true, 'aria-label': 'Model details' });
  const status = h('div.pv-status.mv-status', { role: 'status' });
  const el = h('div.photo-viewer.model-viewer', { role: 'dialog', 'aria-modal': 'true', 'aria-label': '3D model viewer', tabIndex: -1 },
    stage,
    h('div.pv-top', close, h('div.pv-title', name, position), h('div.pv-actions', playBtn, fullBtn, rigBtn, wireBtn, resetBtn, infoBtn, download)),
    clipBar, prev, next, info, status,
  );
  const s = {
    el, stage, canvas, name, position, close, infoBtn, rigBtn, wireBtn, resetBtn, playBtn, fullBtn, clips, clipBar, download, prev, next, info, status,
    infoRigBtn: null,
    model: null, stats: null, scope: 'album', by: '', seq: 0, returnFocus: null, idleTimer: 0, three: null, view: null, wire: false, rig: false, full: false, loading: false,
    resize: null,
  };
  close.addEventListener('click', () => leave(s));
  prev.addEventListener('click', () => step(s, -1));
  next.addEventListener('click', () => step(s, 1));
  infoBtn.addEventListener('click', () => toggleInfo(s));
  rigBtn.addEventListener('click', () => toggleRig(s));
  wireBtn.addEventListener('click', () => toggleWire(s));
  resetBtn.addEventListener('click', () => s.view?.resetView());
  playBtn.addEventListener('click', () => togglePlay(s));
  fullBtn.addEventListener('click', () => void toggleFull(s));
  el.addEventListener('keydown', (e) => onKey(s, e));
  el.addEventListener('pointermove', () => wake(s));
  el.addEventListener('pointerdown', () => wake(s));
  s.resize = new ResizeObserver(() => s.view?.resize(stage.clientWidth, stage.clientHeight));
  s.resize.observe(stage);
  return s;
}

/** Shows model `id`, opening the viewer if it is closed. `in=all` steps through the whole library, `sort` and `order` as its page is sorted. */
export async function showModel(id, query) {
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
  s.by = ['sort', 'order'].filter((k) => query.has(k)).map((k) => `&${k}=${encodeURIComponent(query.get(k))}`).join('');
  wake(s);
  s.view?.clear();
  s.stats = null;
  s.playBtn.hidden = s.fullBtn.hidden = s.rigBtn.hidden = s.clipBar.hidden = true;
  s.full = false;
  let model;
  try {
    model = await api(`/api/models/${id}?in=${scope}${s.by}`);
  } catch (err) {
    if (seq === s.seq) s.status.textContent = err.message;
    return;
  }
  if (seq !== s.seq || v !== s) return;
  s.model = model;
  s.name.textContent = model.name;
  s.position.textContent = `${(model.index + 1).toLocaleString()} of ${model.total.toLocaleString()}`;
  s.prev.hidden = model.previous === null;
  s.next.hidden = model.next === null;
  s.download.href = `/api/models/${model.id}/download`;
  drawInfo(s);

  if (!model.canView) {
    s.status.replaceChildren(h('p', 'This Blender file can’t be opened in 3D: Blender isn’t installed on the server.'),
      model.hasThumb ? h('img.mv-preview', { src: model.thumb, alt: '' }) : null);
    return;
  }
  const coarse = matchMedia('(pointer: coarse)').matches;
  const askFirst = model.format === 'glb' || model.format === 'blend' ? ASK_FIRST_LIGHT_BYTES : ASK_FIRST_BYTES;
  if (coarse && model.size > askFirst) {
    await new Promise((resolve) => {
      s.status.replaceChildren(
        h('p', `This model is ${bytes(model.size)}. Loading it may take a while and use a lot of memory.`),
        h('button.btn.primary', { type: 'button', onclick: resolve }, 'Load it anyway'));
    });
    if (seq !== s.seq || v !== s) return;
  }
  await load(s, seq);
}

async function load(s, seq, from = null) {
  const model = s.model;
  s.status.textContent = model.format === 'blend' && !from ? 'Opening the Blender file…' : 'Loading…';
  s.loading = true;
  s.clipBar.hidden = true;
  try {
    s.three ??= await import('./model-3d.js');
    if (seq !== s.seq || v !== s) return;
    s.view ??= s.three.createStage(s.canvas);
    s.view.resize(s.stage.clientWidth, s.stage.clientHeight);
    const { object, animations, light } = await s.three.loadModel(model, {
      full: s.full,
      onProgress(fraction) {
        if (seq === s.seq && fraction !== null) s.status.textContent = `Loading… ${Math.round(fraction * 100)}%`;
      },
    });
    if (seq !== s.seq || v !== s) {
      // Another model was asked for while this one loaded: throw it away.
      object.traverse((o) => o.geometry?.dispose());
      return;
    }
    s.view.show(object, animations);
    if (from) {
      s.view.setClip(from.clip);
      s.view.lookFrom(from.viewpoint);
    }
    s.view.setPlaying(from?.playing ?? false);
    if (s.wire) s.view.setWireframe(true);
    s.stats = s.three.modelStats(object);
    const hasRig = s.view.hasRig;
    const showRig = hasRig && (from ? from.rig : (s.rig || s.stats.meshes === 0));
    s.view.setRig(showRig);
    s.loading = false;
    s.status.textContent = '';
    s.playBtn.hidden = !s.view.hasAnimation;
    s.rigBtn.hidden = !hasRig;
    s.fullBtn.hidden = !light && !s.full;
    s.fullBtn.setAttribute('aria-pressed', String(s.full));
    const names = s.view.clipNames;
    s.clipBar.hidden = names.length < 2;
    s.clips.replaceChildren(...names.map((name, i) => h('option', { value: String(i) }, name)));
    s.clips.value = String(s.view.clip);
    syncPlay(s);
    drawInfo(s);
    syncRig(s);
    s.el.dataset.loaded = String(model.id);
    // Share a still thumbnail by default, or a turntable when enabled in Appearance.
    const animated = wantsAnimated();
    let needsPoster = !model.hasThumb;
    if (!needsPoster && animated) {
      try {
        const check = await fetch(thumbUrl(model.thumb, true), { method: 'HEAD', credentials: 'same-origin' });
        needsPoster = !check.ok;
      } catch {
        needsPoster = false;
      }
    }
    if (needsPoster && seq === s.seq && v === s) {
      try {
        const blob = animated ? await s.view.turntable() : await s.view.snapshot();
        if (blob && seq === s.seq && v === s) {
          const res = await fetch(`/api/models/${model.id}/thumb`, {
            method: 'PUT', body: blob,
            headers: { 'Content-Type': animated ? 'video/x-motion-jpeg' : 'image/jpeg', 'X-Requested-With': 'rubicon' },
            credentials: 'same-origin',
          });
          if (res.ok) {
            model.hasThumb = true;
            refreshModelThumb(model, animated);
          }
        }
      } catch {
        // A thumbnail is a nicety; the model is shown either way.
      }
    }
  } catch (err) {
    if (seq !== s.seq) return;
    s.loading = false;
    s.status.textContent = err?.message && !/^[A-Z]+Loader/.test(err.message) && err.message.length < 200
      ? err.message
      : `This ${formatName(model.format)} file couldn’t be shown.`;
  }
}

export function closeModelViewer() {
  if (!v) return;
  const s = v;
  v = null;
  s.seq++;
  clearTimeout(s.idleTimer);
  s.resize.disconnect();
  s.view?.dispose();
  s.el.remove();
  document.documentElement.classList.remove('photo-open');
  resumeModelThumbs();
  const tile = s.model && document.querySelector(`[data-model="${s.model.id}"]`);
  const target = tile ?? (s.returnFocus?.isConnected ? s.returnFocus : null);
  target?.focus({ preventScroll: !tile });
  if (tile) tile.scrollIntoView({ block: 'nearest' });
}

function leave(s) {
  if (canGoBack()) history.back();
  else go(s.model ? (s.scope === 'all' ? `/models/${s.model.libraryId}` : `/album/${s.model.albumId}`) : '/', { replace: true });
}

function step(s, dir) {
  const target = dir < 0 ? s.model?.previous : s.model?.next;
  if (target === null || target === undefined) return;
  go(`/model/${target}?in=${s.scope}${s.by}`, { replace: true });
}

function toggleInfo(s) {
  s.info.hidden = !s.info.hidden;
  s.infoBtn.setAttribute('aria-pressed', String(!s.info.hidden));
  s.el.classList.toggle('pv-with-info', !s.info.hidden);
  // The drawing area changes width with the panel.
  requestAnimationFrame(() => s.view?.resize(s.stage.clientWidth, s.stage.clientHeight));
}

function toggleWire(s) {
  s.wire = !s.wire;
  s.wireBtn.setAttribute('aria-pressed', String(s.wire));
  s.view?.setWireframe(s.wire);
}

function toggleRig(s) {
  if (!s.view?.hasRig) return;
  const next = !s.view.rig;
  s.rig = next;
  s.view.setRig(next);
  syncRig(s);
  announce(next ? 'Armature and rigging shown' : 'Armature and rigging hidden');
}

function syncRig(s) {
  const on = !!s.view?.rig;
  s.rigBtn.setAttribute('aria-pressed', String(on));
  s.rigBtn.title = on ? 'Hide armature and rigging (B)' : 'Show armature and rigging (B)';
  if (s.infoRigBtn) {
    s.infoRigBtn.setAttribute('aria-pressed', String(on));
    s.infoRigBtn.replaceChildren(icon('rig'), on ? 'Hide armature & rigging' : 'Show armature & rigging');
  }
}

function togglePlay(s) {
  if (!s.view?.hasAnimation) return;
  s.view.setPlaying(!s.view.playing);
  syncPlay(s);
}

function pickClip(s, index) {
  s.view?.setClip(index);
  s.playBtn.hidden = !s.view?.hasAnimation;
  syncPlay(s);
}

/** Swaps between the server's copy with smaller textures and the file's own, keeping the view. */
async function toggleFull(s) {
  if (!s.view || s.fullBtn.hidden || s.loading) return;
  s.full = !s.full;
  const from = { viewpoint: s.view.viewpoint(), clip: s.view.clip, playing: s.view.playing, rig: s.view.rig };
  await load(s, ++s.seq, from);
}

function syncPlay(s) {
  const playing = !!s.view?.playing;
  s.playBtn.replaceChildren(icon(playing ? 'pause' : 'play'));
  s.playBtn.setAttribute('aria-label', playing ? 'Pause animation' : 'Play animation');
}

function drawInfo(s) {
  if (!s.model) return;
  const infoRigBtn = s.view?.hasRig
    ? h('button.btn.small.mv-rig-toggle', {
        type: 'button',
        'aria-pressed': String(!!s.view.rig),
        onclick: () => toggleRig(s),
      }, icon('rig'), s.view.rig ? 'Hide armature & rigging' : 'Show armature & rigging')
    : null;
  s.infoRigBtn = infoRigBtn;
  const coverBtn = h('button.btn.small', {
    type: 'button',
    async onclick() {
      try {
        await api(`/api/albums/${s.model.albumId}/cover`, { method: 'PUT', body: { modelId: s.model.id } });
        toast(`Set as cover for ${s.model.albumName}`);
      } catch (err) {
        toast(err.message, 'error');
      }
    },
  }, '★ Use as folder cover');
  s.info.replaceChildren(
    h('h2', 'Details'),
    h('div.mv-info-actions', infoRigBtn, coverBtn),
    h('dl', modelFacts(s.model, s.stats).flatMap(([k, val]) => [h('dt', k), h('dd', val)])),
  );
}

function onKey(s, e) {
  wake(s);
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // The animation list uses the arrows and letters itself.
  if (e.target === s.clips && e.key !== 'Escape' && e.key !== 'Tab') return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key === 'Escape') {
    e.preventDefault();
    leave(s);
  } else if (key === 'ArrowLeft') {
    e.preventDefault();
    step(s, -1);
  } else if (key === 'ArrowRight') {
    e.preventDefault();
    step(s, 1);
  } else if (key === 'i') {
    toggleInfo(s);
  } else if (key === 'w') {
    toggleWire(s);
  } else if (key === 'b') {
    toggleRig(s);
  } else if (key === 't') {
    void toggleFull(s);
  } else if (key === 'r' || key === '0') {
    s.view?.resetView();
  } else if (key === ' ' && e.target === s.el || key === ' ' && e.target === s.canvas) {
    e.preventDefault();
    togglePlay(s);
  } else if (key === 'Tab') {
    const items = [...s.el.querySelectorAll('button:not([hidden]), a[href], select')].filter((x) => !x.closest('[hidden]'));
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
