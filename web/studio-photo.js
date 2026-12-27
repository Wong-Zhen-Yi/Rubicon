// Rubicon Photo Studio — Interactive non-destructive photo editor for humans.
// Live instant preview in browser + lossless/exact FFmpeg server export (download or save copy beside original).
import { api, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';

const PRESET_LIST = [
  ['none', 'Original'],
  ['cinematic', 'Cinematic'],
  ['vivid', 'Vivid'],
  ['bw', 'B&W'],
  ['warm', 'Warm'],
  ['cool', 'Cool'],
  ['matte', 'Matte'],
  ['vintage', 'Vintage'],
  ['dramatic', 'Dramatic'],
  ['sepia', 'Sepia'],
];

const CROP_RATIOS = [
  ['none', 'No Crop'],
  ['1:1', '1:1 Square'],
  ['4:3', '4:3'],
  ['3:2', '3:2'],
  ['16:9', '16:9'],
  ['9:16', '9:16'],
];

function defaultRecipe() {
  return {
    rotate: 0,
    straighten: 0,
    flipX: false,
    flipY: false,
    cropRatio: 'none',
    exposure: 0,
    brightness: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    tint: 0,
    highlights: 0,
    shadows: 0,
    gamma: 1,
    autoLevels: false,
    sharpen: 0,
    blur: 0,
    denoise: 0,
    vignette: 0,
    preset: 'none',
    text: '',
    textPos: 'bottom-right',
    resizeWidth: '',
    format: 'png',
    quality: 92,
  };
}

function cssPreviewFilter(r) {
  const parts = [];
  const bright = Math.max(0.1, 1 + r.brightness / 100 + r.exposure * 0.35);
  const contrast = Math.max(0.1, 1 + r.contrast / 100 + (r.highlights - r.shadows) * 0.0015);
  const sat = Math.max(0, 1 + r.saturation / 100);
  if (Math.abs(bright - 1) > 0.005) parts.push(`brightness(${bright.toFixed(3)})`);
  if (Math.abs(contrast - 1) > 0.005) parts.push(`contrast(${contrast.toFixed(3)})`);
  if (Math.abs(sat - 1) > 0.005) parts.push(`saturate(${sat.toFixed(3)})`);
  if (r.temperature > 0) parts.push(`sepia(${(r.temperature / 250).toFixed(3)})`);
  if (r.temperature < 0) parts.push(`hue-rotate(${(r.temperature * 0.18).toFixed(1)}deg)`);
  if (r.blur > 0) parts.push(`blur(${(r.blur * 0.5).toFixed(1)}px)`);
  switch (r.preset) {
    case 'bw': parts.push('grayscale(1)', 'contrast(1.12)'); break;
    case 'sepia': parts.push('sepia(0.9)'); break;
    case 'cinematic': parts.push('contrast(1.14)', 'saturate(0.92)'); break;
    case 'vivid': parts.push('contrast(1.12)', 'saturate(1.32)'); break;
    case 'matte': parts.push('contrast(0.92)', 'saturate(0.88)', 'brightness(1.04)'); break;
    case 'warm': parts.push('sepia(0.18)', 'saturate(1.08)'); break;
    case 'cool': parts.push('hue-rotate(-10deg)', 'saturate(1.02)'); break;
    case 'dramatic': parts.push('contrast(1.28)', 'saturate(0.82)', 'brightness(0.96)'); break;
    case 'vintage': parts.push('sepia(0.28)', 'contrast(0.95)', 'saturate(0.82)'); break;
    default: break;
  }
  return parts.length ? parts.join(' ') : 'none';
}

function computeNormalizedCrop(ratio, naturalW, naturalH) {
  if (!ratio || ratio === 'none' || !naturalW || !naturalH) return undefined;
  const [rw, rh] = ratio.split(':').map(Number);
  if (!rw || !rh) return undefined;
  const target = rw / rh;
  const cur = naturalW / naturalH;
  if (Math.abs(cur - target) < 0.005) return undefined;
  if (cur > target) {
    const newW = target / cur;
    return { left: (1 - newW) / 2, top: 0, width: newW, height: 1, normalized: true };
  }
  const newH = cur / target;
  return { left: 0, top: (1 - newH) / 2, width: 1, height: newH, normalized: true };
}

function buildApiRecipe(r, naturalW, naturalH) {
  const out = {
    format: r.format,
    quality: r.quality,
  };
  const crop = computeNormalizedCrop(r.cropRatio, naturalW, naturalH);
  if (crop) out.crop = crop;
  const totalRotate = ((r.rotate || 0) + (r.straighten || 0)) % 360;
  if (totalRotate) out.rotate = totalRotate;
  if (r.flipX) out.flipX = true;
  if (r.flipY) out.flipY = true;
  if (r.exposure) out.exposure = r.exposure;
  if (r.brightness) out.brightness = r.brightness;
  if (r.contrast) out.contrast = r.contrast;
  if (r.saturation) out.saturation = r.saturation;
  if (r.temperature) out.temperature = r.temperature;
  if (r.tint) out.tint = r.tint;
  if (r.highlights) out.highlights = r.highlights;
  if (r.shadows) out.shadows = r.shadows;
  if (r.gamma !== 1) out.gamma = r.gamma;
  if (r.autoLevels) out.autoLevels = true;
  if (r.sharpen) out.sharpen = r.sharpen;
  if (r.blur) out.blur = r.blur;
  if (r.denoise) out.denoise = r.denoise;
  if (r.vignette) out.vignette = r.vignette;
  if (r.preset && r.preset !== 'none') out.preset = r.preset;
  if (r.text?.trim()) out.text = { text: r.text.trim(), position: r.textPos, size: 36, color: '#ffffff' };
  const w = Number(r.resizeWidth);
  if (Number.isInteger(w) && w >= 16 && w <= 16384) out.resize = { width: w, fit: 'inside' };
  return out;
}

export async function photoStudioView(ctx) {
  const photoIdParam = Number(ctx?.query?.get('photoId') || 0);
  const state = {
    source: null, // { kind: 'library', photoId, name, url, width, height } | { kind: 'upload', uploadId, name, url, width, height }
    recipe: defaultRecipe(),
    undo: [],
    redo: [],
    compareOriginal: false,
    exporting: false,
    lastResult: null,
    naturalW: 0,
    naturalH: 0,
  };

  const fileInput = h('input', {
    type: 'file',
    accept: 'image/*',
    hidden: true,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) await uploadLocalFile(file);
    },
  });

  const topBar = h('div.st3-toolbar');
  const stage = h('div.stp-stage');
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioPhoto',
    className: 'stp-body',
    left: { title: 'Presets & Crop', iconName: 'palette', className: 'stp-left' },
    center: stage,
    right: { title: 'Adjustments', iconName: 'gear', className: 'stp-controls' },
  });
  const leftPanel = cols.left.body;
  const controls = cols.right.body;
  const body = cols.el;
  const root = h('section.studio-page.stp-root', fileInput, topBar, body);

  function pushRecipe(patch) {
    state.undo.push(structuredClone(state.recipe));
    if (state.undo.length > 60) state.undo.shift();
    state.redo = [];
    Object.assign(state.recipe, patch);
    renderAll();
  }

  function undo() {
    if (!state.undo.length) return;
    state.redo.push(structuredClone(state.recipe));
    state.recipe = state.undo.pop();
    renderAll();
  }

  function redo() {
    if (!state.redo.length) return;
    state.undo.push(structuredClone(state.recipe));
    state.recipe = state.redo.pop();
    renderAll();
  }

  async function uploadLocalFile(file) {
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(`/api/studio/photo/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'rubicon', 'Content-Type': file.type || 'application/octet-stream' },
        body: buf,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed.');
      state.source = {
        kind: 'upload',
        uploadId: data.uploadId,
        name: data.name,
        url: data.url,
        width: data.info.width,
        height: data.info.height,
      };
      state.naturalW = data.info.width;
      state.naturalH = data.info.height;
      state.recipe = defaultRecipe();
      state.undo = [];
      state.redo = [];
      state.lastResult = null;
      renderAll();
      toast(`Loaded "${data.name}"`);
    } catch (err) {
      toast(err.message || 'Could not load photo', 'error');
    }
  }

  async function exportPhoto({ saveBesideOriginal = false } = {}) {
    if (!state.source || state.exporting) return;
    state.exporting = true;
    renderTopBar();
    try {
      const recipe = buildApiRecipe(state.recipe, state.naturalW, state.naturalH);
      const body = {
        ...(state.source.kind === 'library' ? { photoId: state.source.photoId } : { uploadId: state.source.uploadId }),
        saveBesideOriginal,
        recipe,
      };
      const res = await api('/api/studio/photo/render', { method: 'POST', body });
      state.lastResult = res;
      if (saveBesideOriginal && res.savedPath) {
        toast(`Saved edited copy beside original (${res.width}×${res.height})`);
      } else {
        toast(`Rendered ${res.format.toUpperCase()} (${res.width}×${res.height}) in ${res.elapsedMs} ms`);
        const a = document.createElement('a');
        a.href = res.downloadUrl;
        a.download = res.filename;
        a.click();
      }
      renderTopBar();
    } catch (err) {
      toast(err.message || 'Export failed', 'error');
    } finally {
      state.exporting = false;
      renderTopBar();
    }
  }

  function renderTopBar() {
    fill(topBar,
      h('div.st3-group',
        h('span.st3-title', icon('image'), 'Photo Studio'),
        h('button.btn', { type: 'button', onclick: () => fileInput.click() }, 'Open Local Photo…'),
        state.source ? h('span.muted.small', `${state.source.name} (${state.naturalW || state.source.width}×${state.naturalH || state.source.height})`) : null,
      ),
      h('div.st3-group',
        h('button.btn', { type: 'button', disabled: !state.undo.length, onclick: undo }, 'Undo'),
        h('button.btn', { type: 'button', disabled: !state.redo.length, onclick: redo }, 'Redo'),
        h('button.btn', {
          type: 'button',
          disabled: !state.source,
          onclick: () => pushRecipe(defaultRecipe()),
        }, 'Reset'),
        h('button.btn', {
          type: 'button',
          disabled: !state.source,
          'aria-pressed': String(state.compareOriginal),
          onclick: () => { state.compareOriginal = !state.compareOriginal; renderTopBar(); renderStage(); },
        }, state.compareOriginal ? 'Showing Original' : 'Compare Original'),
      ),
      h('div.st3-group',
        state.source?.kind === 'library'
          ? h('button.btn', { type: 'button', disabled: state.exporting, onclick: () => exportPhoto({ saveBesideOriginal: true }) }, 'Save Copy Beside Original')
          : null,
        h('button.btn.primary', {
          type: 'button',
          disabled: !state.source || state.exporting,
          onclick: () => exportPhoto({ saveBesideOriginal: false }),
        }, state.exporting ? 'Exporting…' : `Export ${state.recipe.format.toUpperCase()}`),
      ),
    );
  }

  function renderStage() {
    if (!state.source) {
      fill(stage,
        h('div.stp-dropzone', {
          ondragover: (e) => { e.preventDefault(); },
          ondrop: (e) => {
            e.preventDefault();
            const f = e.dataTransfer?.files?.[0];
            if (f) void uploadLocalFile(f);
          },
        },
          icon('image'),
          h('h2', 'Drop a photo here or open from your computer'),
          h('p.muted', 'Non-destructive edits powered by Rubicon. Originals are never overwritten. You can also click Edit on any photo in your library.'),
          h('button.btn.primary', { type: 'button', onclick: () => fileInput.click() }, 'Choose Photo'),
        ),
      );
      return;
    }

    const r = state.recipe;
    const transforms = [];
    if (!state.compareOriginal) {
      if (r.flipX) transforms.push('scaleX(-1)');
      if (r.flipY) transforms.push('scaleY(-1)');
      const totalRotate = (r.rotate || 0) + (r.straighten || 0);
      if (totalRotate) transforms.push(`rotate(${totalRotate}deg)`);
    }
    const img = h('img.stp-preview-img', {
      src: state.source.url,
      alt: state.source.name,
      style: {
        filter: state.compareOriginal ? 'none' : cssPreviewFilter(r),
        transform: transforms.join(' ') || 'none',
      },
      onload: () => {
        if (img.naturalWidth && img.naturalHeight && (!state.naturalW || !state.naturalH)) {
          state.naturalW = img.naturalWidth;
          state.naturalH = img.naturalHeight;
          renderTopBar();
        }
      },
    });

    const crop = !state.compareOriginal ? computeNormalizedCrop(r.cropRatio, state.naturalW, state.naturalH) : null;
    const cropBox = crop ? h('div.stp-crop-box', {
      style: {
        left: `${crop.left * 100}%`,
        top: `${crop.top * 100}%`,
        width: `${crop.width * 100}%`,
        height: `${crop.height * 100}%`,
      },
    }) : null;

    const vignetteOverlay = !state.compareOriginal && r.vignette > 0
      ? h('div.stp-vignette', { style: { opacity: String(r.vignette / 100) } })
      : null;

    const textBadge = !state.compareOriginal && r.text?.trim()
      ? h('div.stp-text-preview.' + r.textPos, r.text.trim())
      : null;

    fill(stage,
      h('div.stp-canvas-frame',
        img,
        cropBox,
        vignetteOverlay,
        textBadge,
        state.compareOriginal ? h('span.stp-before-pill', 'ORIGINAL') : null,
      ),
    );
  }

  function slider(label, key, min, max, step = 1) {
    const val = state.recipe[key];
    const out = h('span.stp-val', String(val));
    let beforeDrag = null;
    const inp = h('input.stp-range', {
      type: 'range',
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(val),
      oninput: () => {
        if (!beforeDrag) beforeDrag = structuredClone(state.recipe);
        state.recipe[key] = Number(inp.value);
        out.textContent = inp.value;
        renderStage();
      },
      onchange: () => {
        const nextVal = Number(inp.value);
        const snapshot = beforeDrag ?? structuredClone(state.recipe);
        beforeDrag = null;
        if (snapshot[key] === nextVal) return;
        state.undo.push(snapshot);
        if (state.undo.length > 60) state.undo.shift();
        state.redo = [];
        state.recipe[key] = nextVal;
        renderAll();
      },
    });
    return h('label.stp-slider', h('div.stp-slider-head', h('span', label), out), inp);
  }

  function renderLeftPanel() {
    const r = state.recipe;
    fill(leftPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Source'),
        state.source
          ? h('div.st3-readonly',
              h('strong', { style: { display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, state.source.name),
              h('span.muted.small', `${state.naturalW || state.source.width}×${state.naturalH || state.source.height} · ${state.source.kind === 'library' ? 'Library' : 'Local'}`),
            )
          : h('p.muted.small', { style: { margin: '0' } }, 'No photo loaded yet.'),
        h('button.btn.small', { type: 'button', onclick: () => fileInput.click() }, icon('image'), 'Open Photo…'),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Color Presets'),
        h('div.stp-presets',
          ...PRESET_LIST.map(([id, label]) =>
            h('button.st3-pill' + (r.preset === id ? '.active' : ''), {
              type: 'button',
              onclick: () => pushRecipe({ preset: id }),
            }, label),
          ),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Crop & Geometry'),
        h('div.stp-presets',
          ...CROP_RATIOS.map(([id, label]) =>
            h('button.st3-pill' + (r.cropRatio === id ? '.active' : ''), {
              type: 'button',
              onclick: () => pushRecipe({ cropRatio: id }),
            }, label),
          ),
        ),
        h('div.st3-grid2', { style: { marginTop: '8px' } },
          h('button.btn', { type: 'button', onclick: () => pushRecipe({ rotate: (r.rotate - 90 + 360) % 360 }) }, '↺ -90°'),
          h('button.btn', { type: 'button', onclick: () => pushRecipe({ rotate: (r.rotate + 90) % 360 }) }, '↻ +90°'),
          h('button.btn', { type: 'button', 'aria-pressed': String(r.flipX), onclick: () => pushRecipe({ flipX: !r.flipX }) }, 'Flip H'),
          h('button.btn', { type: 'button', 'aria-pressed': String(r.flipY), onclick: () => pushRecipe({ flipY: !r.flipY }) }, 'Flip V'),
        ),
        slider('Straighten (°)', 'straighten', -45, 45, 1),
      ),
    );
  }

  function renderControls() {
    const r = state.recipe;
    fill(controls,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Light & Color'),
        slider('Exposure (EV)', 'exposure', -2, 2, 0.1),
        slider('Brightness', 'brightness', -100, 100, 1),
        slider('Contrast', 'contrast', -100, 100, 1),
        slider('Saturation', 'saturation', -100, 100, 1),
        slider('Temperature', 'temperature', -100, 100, 1),
        slider('Tint', 'tint', -100, 100, 1),
        slider('Highlights', 'highlights', -100, 100, 1),
        slider('Shadows', 'shadows', -100, 100, 1),
        h('label.st3-check',
          h('input', { type: 'checkbox', checked: r.autoLevels, onchange: (e) => pushRecipe({ autoLevels: e.target.checked }) }),
          'Auto Levels (applied on export)',
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Detail & Effects'),
        slider('Sharpen', 'sharpen', 0, 100, 5),
        slider('Blur', 'blur', 0, 20, 0.5),
        slider('Denoise', 'denoise', 0, 100, 5),
        slider('Vignette', 'vignette', 0, 100, 5),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Watermark / Text'),
        h('input.st3-text', {
          placeholder: 'Optional caption or watermark…',
          value: r.text,
          onchange: (e) => pushRecipe({ text: e.target.value }),
        }),
        h('select.st3-select.full', {
          style: { marginTop: '6px' },
          onchange: (e) => pushRecipe({ textPos: e.target.value }),
        }, ...['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center'].map((p) =>
          h('option', { value: p, selected: r.textPos === p }, `Position: ${p}`),
        )),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Export Settings'),
        h('div.st3-grid2',
          h('label.st3-field', h('span', 'Format'), h('select.st3-select', {
            onchange: (e) => pushRecipe({ format: e.target.value }),
          }, ...['png', 'jpeg', 'webp', 'avif'].map((f) => h('option', { value: f, selected: r.format === f }, f.toUpperCase())))),
          h('label.st3-field', h('span', 'Max Width'), h('input.st3-num', {
            type: 'number',
            placeholder: 'Original',
            value: String(r.resizeWidth || ''),
            onchange: (e) => pushRecipe({ resizeWidth: e.target.value }),
          })),
        ),
        slider('Quality', 'quality', 40, 100, 1),
      ),
    );
  }

  function renderAll() {
    renderTopBar();
    renderLeftPanel();
    renderStage();
    renderControls();
  }

  // Load library photo if opened from Photo Viewer
  if (Number.isInteger(photoIdParam) && photoIdParam > 0) {
    try {
      const p = await api(`/api/studio/photo/library/${photoIdParam}`);
      state.source = {
        kind: 'library',
        photoId: p.id,
        name: p.name,
        url: p.full,
        width: p.width || 0,
        height: p.height || 0,
      };
      state.naturalW = p.width || 0;
      state.naturalH = p.height || 0;
    } catch (err) {
      toast(err.message || 'Could not load photo', 'error');
    }
  }

  renderAll();

  return {
    el: root,
    title: 'Photo Studio',
    cleanup() {},
  };
}
