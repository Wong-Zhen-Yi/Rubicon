// Rubicon Photo Studio — Complete Windows Paint, Snipping Tool, Photos & Paint 3D Editor.
// Capabilities:
//   - Interactive Crop & Transform (8 handles, move box, darkened mask, rule-of-thirds, aspect presets, rotate, flip, auto-zoom straighten)
//   - Markup & Paint (Ballpoint Pen, Highlighter, 10 Paint 3D brushes, Eraser, Fill Bucket, Eyedropper, Spot Heal, Redact Blackout/Blur/Pixelate, Shift straight lines, Snipping Tool Ruler)
//   - 2D Layers (add, duplicate, hide/show, opacity, reorder, merge down, flatten, import image as layer)
//   - Selection (Rect & Free-form Lasso, drag-to-move pixels, Cut/Copy/Paste, Crop to selection, Delete, Make Sticker / 3D Cutout, Magic Select)
//   - Shapes (20 shapes incl. Arrows & Callouts), Text (2D & 3D), Stickers & Textures, 3D Shapes & Models (GLB export)
//   - Effects (360° Lighting Wheel + 16 mood filters with 0–100% intensity), Adjust (Auto Enhance, Highlights, Shadows, Tint, Sharpness, Exposure, Before/After compare)
//   - Canvas (1-click Remove / Blur / Replace Background, Resize by px or %, Skew H/V, Transparent canvas)
//   - Zoom & Pan (25%–400% + Fit, Ctrl+Wheel zoom, Space+Drag pan), Clipboard Copy/Paste, History Replay
import { api, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';
import {
  createProceduralTextureCanvas,
  createStickerCanvas,
  draw2DShape,
  floodFillCanvas,
  PAINT3D_2D_SHAPES,
  PAINT3D_3D_DOODLES,
  PAINT3D_3D_MODELS,
  PAINT3D_3D_PRIMITIVES,
  PAINT3D_BRUSHES,
  PAINT3D_EFFECTS,
  PAINT3D_FINISHES,
  PAINT3D_STICKERS,
  PAINT3D_SWATCHES,
  PAINT3D_TEXTURES,
  Paint3DSceneController,
  paintBrushSegment,
  runMagicSelect,
} from './photo-paint3d.js';
import {
  applyBackgroundAction,
  applyRedactRegion,
  applySkewToCanvas,
  applySpotHeal,
  applyToneAdjustmentsToCanvas,
  autoEnhanceCanvas,
  computeStraightenScale,
  cropCursorForHandle,
  drawCropOverlay,
  drawRulerOverlay,
  hitTestCropHandle,
  hitTestRuler,
  makeCenteredCropBox,
  snapPointToRuler,
  updateCropBox,
} from './photo-tools.js';

const TOOL_TABS = [
  { id: 'crop', label: 'Crop', icon: 'image' },
  { id: 'brushes', label: 'Markup', icon: 'edit' },
  { id: 'shapes2d', label: 'Shapes', icon: 'grid' },
  { id: 'text', label: 'Text', icon: 'cc' },
  { id: 'stickers', label: 'Stickers', icon: 'spark' },
  { id: 'shapes3d', label: '3D shapes', icon: 'cube' },
  { id: 'effects', label: 'Effects', icon: 'palette' },
  { id: 'photo', label: 'Adjust', icon: 'gear' },
  { id: 'canvas', label: 'Canvas', icon: 'drive' },
];

const CROP_RATIOS = [
  ['free', 'Free'],
  ['original', 'Original'],
  ['1:1', '1:1 Square'],
  ['4:3', '4:3'],
  ['3:2', '3:2'],
  ['16:9', '16:9'],
  ['9:16', '9:16'],
  ['4:5', '4:5'],
];

function defaultAdjustments() {
  return {
    exposure: 0,
    brightness: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    saturation: 0,
    temperature: 0,
    tint: 0,
    sharpness: 0,
    blur: 0,
    vignette: 0,
    effect: 'none',
    effectIntensity: 100,
    straighten: 0,
  };
}

function buildCssFilter(adj) {
  const parts = [];
  const bright = Math.max(0.1, 1 + adj.brightness / 100 + adj.exposure * 0.35 + adj.shadows * 0.002 - adj.highlights * 0.0015);
  const contrast = Math.max(0.1, 1 + adj.contrast / 100 + (adj.sharpness || 0) * 0.0025);
  const sat = Math.max(0, 1 + adj.saturation / 100);
  if (Math.abs(bright - 1) > 0.005) parts.push(`brightness(${bright.toFixed(3)})`);
  if (Math.abs(contrast - 1) > 0.005) parts.push(`contrast(${contrast.toFixed(3)})`);
  if (Math.abs(sat - 1) > 0.005) parts.push(`saturate(${sat.toFixed(3)})`);
  if (adj.temperature > 0) parts.push(`sepia(${(adj.temperature / 250).toFixed(3)})`);
  const hueDeg = (adj.temperature < 0 ? adj.temperature * 0.18 : 0) + (adj.tint || 0) * 0.35;
  if (Math.abs(hueDeg) > 0.2) parts.push(`hue-rotate(${hueDeg.toFixed(1)}deg)`);
  if (adj.blur > 0) parts.push(`blur(${(adj.blur * 0.5).toFixed(1)}px)`);
  const fx = PAINT3D_EFFECTS.find((e) => e.id === adj.effect);
  if (fx && fx.filter !== 'none' && (adj.effectIntensity ?? 100) > 0) {
    const scale = Math.max(0, Math.min(1, (adj.effectIntensity ?? 100) / 100));
    if (scale >= 0.99) {
      parts.push(fx.filter);
    } else {
      // Interpolate numeric filter tokens smoothly toward identity
      const scaled = fx.filter.replace(/([a-z-]+)\(([-\d.]+)(deg|px|%)?\)/gi, (_m, fn, val, unit = '') => {
        const n = Number(val);
        const id = /^(brightness|contrast|saturate)$/i.test(fn) ? 1 : 0;
        const v = id + (n - id) * scale;
        return `${fn}(${v.toFixed(2)}${unit})`;
      });
      parts.push(scaled);
    }
  }
  return parts.length ? parts.join(' ') : 'none';
}

function makeLayerCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export async function photoStudioView(ctx) {
  const photoIdParam = Number(ctx?.query?.get('photoId') || 0);
  let nextLayerNum = 2;

  const st = {
    source: null, // null | { kind: 'library'|'upload', photoId?, name, url }
    tab: photoIdParam > 0 ? 'crop' : 'brushes',
    // Markup & Brush state
    markupMode: 'brush', // 'brush' | 'heal' | 'redact'
    redactMode: 'blackout', // 'blackout' | 'blur' | 'pixelate'
    redactStrength: 14,
    healSize: 18,
    brushId: 'ballpoint',
    brushSize: 10,
    opacity: 100,
    color: '#f2b544',
    strokeColor: '#ffffff',
    finish: 'matte',
    eyedropper: false,
    // Snipping Tool straight-edge ruler
    ruler: { visible: false, x: 640, y: 360, angle: 0 },
    // Interactive Crop state
    cropBox: null, // { x, y, w, h }
    cropRatio: 'free',
    // 2D shape state
    shape2d: 'arrowRight',
    shapeFilled: false,
    shapeStroked: true,
    shapeStrokeWidth: 5,
    // 3D state
    doodleMode: null,
    is3DView: false,
    // Stickers & Textures
    stickerId: 'star',
    customStickers: [],
    stickerSize: 120,
    textureId: 'none',
    // Text
    textMode: '2d',
    textValue: 'Annotation',
    textFont: 'system-ui, sans-serif',
    textSize: 52,
    textBold: true,
    textItalic: false,
    textUnderline: false,
    textBg: false,
    // Canvas, Resize & Skew, Background tools
    canvasW: 1280,
    canvasH: 720,
    showCanvas: true,
    transparentCanvas: false,
    resizeUnit: 'px', // 'px' | 'pct'
    lockAspect: true,
    resizeImageWithCanvas: true,
    skewX: 0,
    skewY: 0,
    bgSensitivity: 42,
    bgBlur: 14,
    bgReplaceColor: '#1e293b',
    // Multi-layer 2D stack (MS Paint Windows 11 parity)
    layers: [],
    activeLayerId: null,
    // Selection & Magic Select
    selectMode: null, // null | 'rect' | 'lasso' | 'magic'
    selectionBox: null, // { x, y, w, h }
    lassoPoints: [], // [{ x, y }]
    floatingSelection: null, // { canvas, x, y, w, h }
    magicStep: 'box',
    magicBrush: 'add',
    magicAutofill: true,
    magicStrokes: [],
    clipboardCutout: null,
    // Zoom, Pan, Cursor & Before/After
    zoom: 1,
    panX: 0,
    panY: 0,
    spaceDown: false,
    cursorPos: null,
    comparing: false,
    originalSnap: null, // HTMLCanvasElement of untouched original
    // Photo adjustments & export
    adj: defaultAdjustments(),
    lightAngle: 45,
    lightElevation: 42,
    format: 'png',
    quality: 92,
    exporting: false,
    // History
    history: [],
    historyIdx: -1,
    replaying: false,
  };

  // Canvases: paintCanvas (composited 2D), overlayCanvas (crop / selection / ruler / previews), webglCanvas (3D)
  const paintCanvas = document.createElement('canvas');
  paintCanvas.width = st.canvasW;
  paintCanvas.height = st.canvasH;
  paintCanvas.className = 'p3d-canvas p3d-paint';
  const paintCtx = paintCanvas.getContext('2d', { willReadFrequently: true });

  const overlayCanvas = document.createElement('canvas');
  overlayCanvas.width = st.canvasW;
  overlayCanvas.height = st.canvasH;
  overlayCanvas.className = 'p3d-canvas p3d-overlay';
  const overlayCtx = overlayCanvas.getContext('2d');

  const webglCanvas = document.createElement('canvas');
  webglCanvas.width = st.canvasW;
  webglCanvas.height = st.canvasH;
  webglCanvas.className = 'p3d-canvas p3d-webgl';

  const scene3d = new Paint3DSceneController(webglCanvas, paintCanvas);

  // ---------- Layer Helpers ----------

  function createLayer(name = `Layer ${nextLayerNum++}`, fillWhite = false) {
    const canvas = makeLayerCanvas(st.canvasW, st.canvasH);
    if (fillWhite) {
      const lctx = canvas.getContext('2d');
      lctx.fillStyle = '#ffffff';
      lctx.fillRect(0, 0, st.canvasW, st.canvasH);
    }
    return {
      id: `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      visible: true,
      opacity: 100,
      canvas,
    };
  }

  function activeLayer() {
    let layer = st.layers.find((l) => l.id === st.activeLayerId);
    if (!layer && st.layers.length) {
      layer = st.layers[st.layers.length - 1];
      st.activeLayerId = layer.id;
    }
    return layer;
  }

  function activeCtx() {
    const l = activeLayer();
    return l ? l.canvas.getContext('2d', { willReadFrequently: true }) : paintCtx;
  }

  function compositeLayersToPaint() {
    paintCtx.clearRect(0, 0, st.canvasW, st.canvasH);
    if (!st.transparentCanvas) {
      paintCtx.fillStyle = '#ffffff';
      paintCtx.fillRect(0, 0, st.canvasW, st.canvasH);
    }
    for (const l of st.layers) {
      if (!l.visible) continue;
      paintCtx.save();
      paintCtx.globalAlpha = Math.max(0, Math.min(1, l.opacity / 100));
      paintCtx.drawImage(l.canvas, 0, 0);
      paintCtx.restore();
    }
    if (st.floatingSelection) {
      paintCtx.drawImage(st.floatingSelection.canvas, st.floatingSelection.x, st.floatingSelection.y, st.floatingSelection.w, st.floatingSelection.h);
    }
    scene3d.syncCanvasTexture();
  }

  function commitFloatingSelection() {
    if (!st.floatingSelection) return;
    const f = st.floatingSelection;
    activeCtx().drawImage(f.canvas, f.x, f.y, f.w, f.h);
    st.floatingSelection = null;
    compositeLayersToPaint();
  }

  function initFreshLayerStack(fillWhite = !st.transparentCanvas) {
    nextLayerNum = 2;
    const base = createLayer('Background', fillWhite);
    st.layers = [base];
    st.activeLayerId = base.id;
    compositeLayersToPaint();
  }

  // ---------- File Inputs ----------

  const fileInput = h('input', {
    type: 'file',
    accept: 'image/*',
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) await loadLocalImageFile(f, false);
    },
  });

  const layerFileInput = h('input', {
    type: 'file',
    accept: 'image/*',
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) await loadLocalImageFile(f, true);
    },
  });

  const stickerFileInput = h('input', {
    type: 'file',
    accept: 'image/*',
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        const id = `custom_${Date.now().toString(36)}`;
        st.customStickers.push({ id, label: f.name.replace(/\.[^.]+$/, '').slice(0, 14), image: img, url });
        st.stickerId = id;
        renderRight();
        toast(`Added custom sticker "${f.name}"`);
      };
      img.src = url;
    },
  });

  const topBar = h('div.st3-toolbar');
  const viewport = h('div.p3d-viewport');
  const hud = h('div.p3d-hud');
  const stage = h('div.stp-stage.p3d-stage', viewport, hud);
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioPhoto',
    className: 'stp-body',
    left: { title: 'Tools & Layers', iconName: 'palette', className: 'stp-left' },
    center: stage,
    right: { title: 'Options', iconName: 'gear', className: 'stp-controls' },
  });
  const leftPanel = cols.left.body;
  const rightPanel = cols.right.body;
  const root = h('section.studio-page.stp-root.p3d-root', fileInput, layerFileInput, stickerFileInput, topBar, cols.el);

  // ---------- History Management ----------

  function captureOriginalSnap() {
    const c = makeLayerCanvas(st.canvasW, st.canvasH);
    c.getContext('2d').drawImage(paintCanvas, 0, 0);
    st.originalSnap = c;
  }

  function pushHistory() {
    commitFloatingSelection();
    compositeLayersToPaint();
    const snap = {
      width: st.canvasW,
      height: st.canvasH,
      activeLayerId: st.activeLayerId,
      transparentCanvas: st.transparentCanvas,
      layers: st.layers.map((l) => ({
        id: l.id,
        name: l.name,
        visible: l.visible,
        opacity: l.opacity,
        imageData: l.canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, st.canvasW, st.canvasH),
      })),
    };
    st.history = st.history.slice(0, st.historyIdx + 1);
    st.history.push(snap);
    if (st.history.length > 35) st.history.shift();
    st.historyIdx = st.history.length - 1;
    renderTopBar();
    renderHud();
  }

  function restoreHistoryAt(idx) {
    if (idx < 0 || idx >= st.history.length) return;
    st.historyIdx = idx;
    st.floatingSelection = null;
    const snap = st.history[idx];
    if (snap.width !== st.canvasW || snap.height !== st.canvasH) {
      resizeCanvasesRaw(snap.width, snap.height);
    }
    st.transparentCanvas = snap.transparentCanvas;
    st.layers = snap.layers.map((ls) => {
      const c = makeLayerCanvas(snap.width, snap.height);
      c.getContext('2d').putImageData(ls.imageData, 0, 0);
      return { id: ls.id, name: ls.name, visible: ls.visible, opacity: ls.opacity, canvas: c };
    });
    st.activeLayerId = snap.activeLayerId;
    compositeLayersToPaint();
    if (st.tab === 'crop') st.cropBox = makeCenteredCropBox(st.canvasW, st.canvasH, st.cropRatio);
    redrawOverlay();
    renderAll();
  }

  function undo() {
    if (st.historyIdx > 0) restoreHistoryAt(st.historyIdx - 1);
  }

  function redo() {
    if (st.historyIdx < st.history.length - 1) restoreHistoryAt(st.historyIdx + 1);
  }

  async function replayHistory() {
    if (st.replaying || st.history.length < 2) return;
    st.replaying = true;
    renderTopBar();
    for (let i = 0; i < st.history.length; i++) {
      if (!st.replaying) break;
      restoreHistoryAt(i);
      await new Promise((r) => setTimeout(r, 240));
    }
    st.replaying = false;
    renderTopBar();
  }

  function resizeCanvasesRaw(w, h) {
    st.canvasW = Math.max(24, Math.min(4096, Math.round(w)));
    st.canvasH = Math.max(24, Math.min(4096, Math.round(h)));
    paintCanvas.width = st.canvasW;
    paintCanvas.height = st.canvasH;
    overlayCanvas.width = st.canvasW;
    overlayCanvas.height = st.canvasH;
    scene3d.resize(st.canvasW, st.canvasH);
    st.ruler.x = Math.min(st.canvasW, Math.max(0, st.ruler.x));
    st.ruler.y = Math.min(st.canvasH, Math.max(0, st.ruler.y));
  }

  function resizeCanvasUser(newW, newH) {
    commitFloatingSelection();
    const oldLayers = st.layers.map((l) => {
      const copy = makeLayerCanvas(st.canvasW, st.canvasH);
      copy.getContext('2d').drawImage(l.canvas, 0, 0);
      return { ...l, copy };
    });
    resizeCanvasesRaw(newW, newH);
    st.layers = oldLayers.map((l) => {
      const c = makeLayerCanvas(st.canvasW, st.canvasH);
      const lctx = c.getContext('2d');
      if (st.resizeImageWithCanvas) lctx.drawImage(l.copy, 0, 0, st.canvasW, st.canvasH);
      else lctx.drawImage(l.copy, 0, 0);
      return { id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, canvas: c };
    });
    if (st.tab === 'crop') st.cropBox = makeCenteredCropBox(st.canvasW, st.canvasH, st.cropRatio);
    pushHistory();
    renderAll();
    toast(`Resized canvas to ${st.canvasW}×${st.canvasH}`);
  }

  /** Transform all layers by 90° rotate or H/V flip (instant, crisp, just like Paint & Photos). */
  function transformAllLayers(op) {
    commitFloatingSelection();
    const rot90 = op === 'rotCW' || op === 'rotCCW';
    const oldW = st.canvasW;
    const oldH = st.canvasH;
    const newW = rot90 ? oldH : oldW;
    const newH = rot90 ? oldW : oldH;
    const copies = st.layers.map((l) => {
      const copy = makeLayerCanvas(oldW, oldH);
      copy.getContext('2d').drawImage(l.canvas, 0, 0);
      return { ...l, copy };
    });
    resizeCanvasesRaw(newW, newH);
    st.layers = copies.map((l) => {
      const c = makeLayerCanvas(newW, newH);
      const lctx = c.getContext('2d');
      lctx.save();
      lctx.translate(newW / 2, newH / 2);
      if (op === 'rotCW') lctx.rotate(Math.PI / 2);
      else if (op === 'rotCCW') lctx.rotate(-Math.PI / 2);
      else if (op === 'flipH') lctx.scale(-1, 1);
      else if (op === 'flipV') lctx.scale(1, -1);
      lctx.drawImage(l.copy, -oldW / 2, -oldH / 2);
      lctx.restore();
      return { id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, canvas: c };
    });
    if (st.tab === 'crop') st.cropBox = makeCenteredCropBox(st.canvasW, st.canvasH, st.cropRatio);
    pushHistory();
    redrawOverlay();
    renderAll();
  }

  /** Apply interactive crop (plus any active straighten angle) across every layer. */
  function applyInteractiveCrop() {
    commitFloatingSelection();
    const box = st.cropBox ?? { x: 0, y: 0, w: st.canvasW, h: st.canvasH };
    const x = Math.max(0, Math.round(box.x));
    const y = Math.max(0, Math.round(box.y));
    const w = Math.max(24, Math.min(st.canvasW - x, Math.round(box.w)));
    const h = Math.max(24, Math.min(st.canvasH - y, Math.round(box.h)));
    const deg = st.adj.straighten || 0;
    const scale = computeStraightenScale(st.canvasW, st.canvasH, deg);
    const oldW = st.canvasW;
    const oldH = st.canvasH;

    const processed = st.layers.map((l) => {
      let src = l.canvas;
      if (Math.abs(deg) > 0.05) {
        const rot = makeLayerCanvas(oldW, oldH);
        const rctx = rot.getContext('2d');
        rctx.translate(oldW / 2, oldH / 2);
        rctx.scale(scale, scale);
        rctx.rotate((deg * Math.PI) / 180);
        rctx.drawImage(l.canvas, -oldW / 2, -oldH / 2);
        src = rot;
      }
      const cropped = makeLayerCanvas(w, h);
      cropped.getContext('2d').drawImage(src, x, y, w, h, 0, 0, w, h);
      return { id: l.id, name: l.name, visible: l.visible, opacity: l.opacity, canvas: cropped };
    });

    resizeCanvasesRaw(w, h);
    st.layers = processed;
    st.adj.straighten = 0;
    st.cropBox = makeCenteredCropBox(w, h, st.cropRatio);
    pushHistory();
    redrawOverlay();
    renderAll();
    toast(`Cropped to ${w}×${h}`);
  }

  function drawImageToCanvas(img, name, meta, asNewLayer = false) {
    if (asNewLayer) {
      const layer = createLayer(name.replace(/\.[^.]+$/, '').slice(0, 22), false);
      const scale = Math.min(1, st.canvasW / (img.naturalWidth || img.width), st.canvasH / (img.naturalHeight || img.height));
      const dw = Math.round((img.naturalWidth || img.width) * scale);
      const dh = Math.round((img.naturalHeight || img.height) * scale);
      layer.canvas.getContext('2d').drawImage(img, Math.round((st.canvasW - dw) / 2), Math.round((st.canvasH - dh) / 2), dw, dh);
      st.layers.push(layer);
      st.activeLayerId = layer.id;
      pushHistory();
      renderAll();
      toast(`Added "${name}" as new layer`);
      return;
    }

    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const w = Math.max(64, Math.round((img.naturalWidth || img.width) * scale));
    const h = Math.max(64, Math.round((img.naturalHeight || img.height) * scale));
    resizeCanvasesRaw(w, h);
    nextLayerNum = 2;
    const base = createLayer('Background', false);
    base.canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    st.layers = [base];
    st.activeLayerId = base.id;
    st.source = meta;
    st.adj = defaultAdjustments();
    st.zoom = 1;
    st.panX = 0;
    st.panY = 0;
    st.history = [];
    st.historyIdx = -1;
    compositeLayersToPaint();
    captureOriginalSnap();
    if (st.tab === 'crop') st.cropBox = makeCenteredCropBox(w, h, st.cropRatio);
    pushHistory();
    redrawOverlay();
    renderAll();
    toast(`Opened "${name}" (${w}×${h})`);
  }

  async function loadLocalImageFile(file, asNewLayer = false) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      drawImageToCanvas(img, file.name, { kind: 'upload', name: file.name, url }, asNewLayer);
    };
    img.onerror = () => toast('Could not decode image file', 'error');
    img.src = url;
  }

  // ---------- Flatten, Clipboard & Export ----------

  function buildFlattenedCanvas() {
    commitFloatingSelection();
    compositeLayersToPaint();
    const out = document.createElement('canvas');
    out.width = st.canvasW;
    out.height = st.canvasH;
    const octx = out.getContext('2d', { willReadFrequently: true });
    if (!st.transparentCanvas || st.format === 'jpeg') {
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, st.canvasW, st.canvasH);
    }
    octx.save();
    octx.filter = buildCssFilter(st.adj);
    octx.translate(st.canvasW / 2, st.canvasH / 2);
    const deg = st.adj.straighten || 0;
    if (Math.abs(deg) > 0.05) {
      const s = computeStraightenScale(st.canvasW, st.canvasH, deg);
      octx.scale(s, s);
      octx.rotate((deg * Math.PI) / 180);
    }
    if (st.showCanvas) {
      octx.drawImage(paintCanvas, -st.canvasW / 2, -st.canvasH / 2);
    }
    octx.restore();

    applyToneAdjustmentsToCanvas(octx, st.adj);

    if (scene3d.items.length) {
      scene3d.render(true);
      octx.drawImage(webglCanvas, 0, 0, st.canvasW, st.canvasH);
      scene3d.render(false);
    }

    if (st.adj.vignette > 0) {
      const grad = octx.createRadialGradient(
        st.canvasW / 2, st.canvasH / 2, Math.min(st.canvasW, st.canvasH) * 0.25,
        st.canvasW / 2, st.canvasH / 2, Math.max(st.canvasW, st.canvasH) * 0.72,
      );
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, `rgba(0,0,0,${(st.adj.vignette / 100) * 0.8})`);
      octx.fillStyle = grad;
      octx.fillRect(0, 0, st.canvasW, st.canvasH);
    }
    return out;
  }

  async function copyImageToClipboard() {
    try {
      const target = st.selectionBox ? extractSelectionCanvas() : buildFlattenedCanvas();
      if (!target) return;
      const blob = await new Promise((resolve) => target.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('Could not encode PNG');
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        toast(st.selectionBox ? 'Copied selection to clipboard' : 'Copied image to clipboard');
      } else {
        st.clipboardCutout = target;
        toast('Saved to in-app clipboard (browser blocked system clipboard)');
      }
    } catch (err) {
      toast(err.message || 'Could not copy to clipboard', 'error');
    }
  }

  async function pasteFromClipboardEvent(e) {
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (imgItem) {
      e.preventDefault();
      const file = imgItem.getAsFile();
      if (file) await loadLocalImageFile(file, Boolean(st.source || st.history.length > 1));
      return;
    }
    if (st.clipboardCutout) {
      const l = createLayer('Pasted', false);
      l.canvas.getContext('2d').drawImage(st.clipboardCutout, Math.round((st.canvasW - st.clipboardCutout.width) / 2), Math.round((st.canvasH - st.clipboardCutout.height) / 2));
      st.layers.push(l);
      st.activeLayerId = l.id;
      pushHistory();
      renderAll();
      toast('Pasted cutout onto new layer');
    }
  }

  async function exportImage({ saveBesideOriginal = false } = {}) {
    if (st.exporting) return;
    st.exporting = true;
    renderTopBar();
    try {
      const flat = buildFlattenedCanvas();
      const mime = st.format === 'jpeg' ? 'image/jpeg' : st.format === 'webp' ? 'image/webp' : 'image/png';
      const ext = st.format === 'jpeg' ? 'jpg' : st.format === 'webp' ? 'webp' : 'png';
      const blob = await new Promise((resolve) => flat.toBlob(resolve, mime, st.quality / 100));
      if (!blob) throw new Error('Could not encode image.');
      const base = (st.source?.name || 'photo-studio').replace(/\.[^.]+$/, '');
      const filename = `${base}-edited.${ext}`;

      if (saveBesideOriginal && st.source?.kind === 'library') {
        const res = await fetch(
          `/api/studio/photo/save-composite?name=${encodeURIComponent(filename)}&photoId=${st.source.photoId}&saveBesideOriginal=1`,
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'rubicon', 'Content-Type': mime },
            body: await blob.arrayBuffer(),
          },
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not save photo.');
        toast(`Saved edited copy beside original (${st.canvasW}×${st.canvasH})`);
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        toast(`Exported ${filename} (${st.canvasW}×${st.canvasH})`);
      }
    } catch (err) {
      toast(err.message || 'Export failed', 'error');
    } finally {
      st.exporting = false;
      renderTopBar();
    }
  }

  async function exportGlb() {
    try {
      const blob = await scene3d.exportGlbBlob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `photo-studio-3d-${Date.now().toString(36)}.glb`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Exported 3D scene (.GLB)');
    } catch (err) {
      toast(err.message || 'GLB export failed', 'error');
    }
  }

  // ---------- Stage Pointer & Overlay Rendering ----------

  function canvasCoords(e) {
    const rect = overlayCanvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * st.canvasW,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * st.canvasH,
    };
  }

  function clearOverlay() {
    overlayCtx.clearRect(0, 0, st.canvasW, st.canvasH);
  }

  function redrawOverlay() {
    clearOverlay();
    if (st.tab === 'crop' && st.cropBox && !st.is3DView) {
      drawCropOverlay(overlayCtx, st.canvasW, st.canvasH, st.cropBox);
    }
    if (st.selectionBox) {
      const b = st.selectionBox;
      overlayCtx.save();
      overlayCtx.strokeStyle = st.selectMode === 'magic' ? '#7de2bc' : '#f2b544';
      overlayCtx.lineWidth = 2.5;
      overlayCtx.setLineDash([8, 6]);
      overlayCtx.strokeRect(b.x, b.y, b.w, b.h);
      overlayCtx.restore();
    }
    if (st.selectMode === 'lasso' && st.lassoPoints.length > 1) {
      overlayCtx.save();
      overlayCtx.strokeStyle = '#f2b544';
      overlayCtx.fillStyle = 'rgba(242, 181, 68, 0.12)';
      overlayCtx.lineWidth = 2.5;
      overlayCtx.setLineDash([7, 5]);
      overlayCtx.beginPath();
      st.lassoPoints.forEach((p, idx) => (idx === 0 ? overlayCtx.moveTo(p.x, p.y) : overlayCtx.lineTo(p.x, p.y)));
      overlayCtx.closePath();
      overlayCtx.fill();
      overlayCtx.stroke();
      overlayCtx.restore();
    }
    if (st.selectMode === 'magic' && st.magicStrokes.length) {
      for (const s of st.magicStrokes) {
        overlayCtx.save();
        overlayCtx.strokeStyle = s.mode === 'add' ? 'rgba(125,226,188,0.85)' : 'rgba(255,107,107,0.85)';
        overlayCtx.lineWidth = (s.radius || 12) * 2;
        overlayCtx.lineCap = 'round';
        overlayCtx.lineJoin = 'round';
        overlayCtx.beginPath();
        s.points.forEach((pt, idx) => (idx === 0 ? overlayCtx.moveTo(pt.x, pt.y) : overlayCtx.lineTo(pt.x, pt.y)));
        overlayCtx.stroke();
        overlayCtx.restore();
      }
    }
    if (st.ruler.visible && !st.is3DView) {
      drawRulerOverlay(overlayCtx, st.ruler, st.canvasW, st.canvasH);
    }
  }

  function activeStickerObj() {
    return st.customStickers.find((s) => s.id === st.stickerId)
      || PAINT3D_STICKERS.find((s) => s.id === st.stickerId)
      || PAINT3D_STICKERS[0];
  }

  function numericCropAspect() {
    if (st.cropRatio === 'free') return null;
    if (st.cropRatio === 'original') return st.canvasW / Math.max(1, st.canvasH);
    const [rw, rh] = st.cropRatio.split(':').map(Number);
    return rw > 0 && rh > 0 ? rw / rh : null;
  }

  function extractSelectionCanvas() {
    if (st.floatingSelection) {
      const c = makeLayerCanvas(st.floatingSelection.w, st.floatingSelection.h);
      c.getContext('2d').drawImage(st.floatingSelection.canvas, 0, 0);
      return c;
    }
    if (!st.selectionBox) return null;
    const b = st.selectionBox;
    const c = makeLayerCanvas(Math.max(2, Math.round(b.w)), Math.max(2, Math.round(b.h)));
    const cctx = c.getContext('2d');
    if (st.selectMode === 'lasso' && st.lassoPoints.length >= 3) {
      cctx.save();
      cctx.beginPath();
      st.lassoPoints.forEach((p, idx) => (idx === 0 ? cctx.moveTo(p.x - b.x, p.y - b.y) : cctx.lineTo(p.x - b.x, p.y - b.y)));
      cctx.closePath();
      cctx.clip();
      cctx.drawImage(paintCanvas, b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
      cctx.restore();
    } else {
      cctx.drawImage(paintCanvas, b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
    }
    return c;
  }

  function clearSelectionPixelsFromActiveLayer() {
    const lctx = activeCtx();
    if (!st.selectionBox) return;
    const b = st.selectionBox;
    lctx.save();
    if (st.selectMode === 'lasso' && st.lassoPoints.length >= 3) {
      lctx.beginPath();
      st.lassoPoints.forEach((p, idx) => (idx === 0 ? lctx.moveTo(p.x, p.y) : lctx.lineTo(p.x, p.y)));
      lctx.closePath();
      lctx.clip();
    }
    lctx.clearRect(b.x, b.y, b.w, b.h);
    lctx.restore();
    compositeLayersToPaint();
  }

  function applyCropToSelection() {
    const b = st.selectionBox;
    if (!b) return;
    st.cropBox = { x: b.x, y: b.y, w: b.w, h: b.h };
    st.selectionBox = null;
    st.lassoPoints = [];
    st.selectMode = null;
    applyInteractiveCrop();
  }

  function finishMagicSelect() {
    if (!st.selectionBox) return toast('Drag a box around the subject first', 'error');
    const { cutout } = runMagicSelect(paintCanvas, st.selectionBox, st.magicStrokes, st.magicAutofill);
    // Sync autofill back into active layer
    activeCtx().drawImage(paintCanvas, 0, 0);
    const id = `cutout_${Date.now().toString(36)}`;
    const img = new Image();
    img.src = cutout.toDataURL('image/png');
    st.customStickers.push({ id, label: 'Cutout', image: cutout, url: img.src });
    st.stickerId = id;
    scene3d.addCutoutSticker3D(cutout, 'Magic Cutout');
    st.selectionBox = null;
    st.selectMode = null;
    st.magicStrokes = [];
    st.magicStep = 'box';
    clearOverlay();
    pushHistory();
    st.tab = 'shapes3d';
    renderAll();
    toast('Magic Select extracted subject as a movable 3D cutout & saved it in Stickers!');
  }

  let drag = null;

  overlayCanvas.addEventListener('pointerdown', (e) => {
    const rawPt = canvasCoords(e);
    overlayCanvas.setPointerCapture(e.pointerId);

    // Space+Drag or middle-button Pan
    if (st.spaceDown || e.button === 1) {
      drag = { kind: 'pan', startX: e.clientX, startY: e.clientY, origPanX: st.panX, origPanY: st.panY };
      return;
    }

    // 3D View Orbit
    if (st.is3DView) {
      const picked = scene3d.pickAtClientPoint(e.clientX, e.clientY);
      drag = picked && e.shiftKey
        ? { kind: 'move3d', lastX: e.clientX, lastY: e.clientY }
        : { kind: 'orbit3d', lastX: e.clientX, lastY: e.clientY };
      renderRight();
      return;
    }

    // Drag Ruler if clicking directly on the ruler body
    if (st.ruler.visible && hitTestRuler(st.ruler, rawPt)) {
      drag = { kind: 'ruler', startPt: rawPt, origX: st.ruler.x, origY: st.ruler.y };
      return;
    }

    // Eyedropper
    if (st.eyedropper) {
      const px = paintCtx.getImageData(Math.floor(rawPt.x), Math.floor(rawPt.y), 1, 1).data;
      st.color = `#${[px[0], px[1], px[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      st.eyedropper = false;
      renderLeft();
      renderRight();
      toast(`Picked color ${st.color}`);
      return;
    }

    // Interactive Crop Tab
    if (st.tab === 'crop' && !st.selectMode) {
      const hitRadius = Math.max(14, Math.min(st.canvasW, st.canvasH) * 0.025);
      const handle = hitTestCropHandle(st.cropBox, rawPt, hitRadius);
      if (handle) {
        drag = { kind: 'cropHandle', handle, startPt: rawPt, origBox: { ...st.cropBox } };
      } else {
        st.cropBox = { x: rawPt.x, y: rawPt.y, w: 24, h: 24 };
        drag = { kind: 'cropNew', startPt: rawPt };
      }
      redrawOverlay();
      return;
    }

    // Magic Select
    if (st.selectMode === 'magic') {
      if (st.magicStep === 'box') {
        drag = { kind: 'magicBox', start: rawPt };
      } else {
        const stroke = { mode: st.magicBrush, radius: 14, points: [rawPt] };
        st.magicStrokes.push(stroke);
        drag = { kind: 'magicStroke', stroke };
        redrawOverlay();
      }
      return;
    }

    // Rect or Lasso Selection — drag inside existing selection to move pixels!
    if (st.selectMode === 'rect' || st.selectMode === 'lasso') {
      const b = st.selectionBox;
      if (b && rawPt.x >= b.x && rawPt.x <= b.x + b.w && rawPt.y >= b.y && rawPt.y <= b.y + b.h) {
        if (!st.floatingSelection) {
          const cut = extractSelectionCanvas();
          if (cut) {
            clearSelectionPixelsFromActiveLayer();
            st.floatingSelection = { canvas: cut, x: b.x, y: b.y, w: b.w, h: b.h };
          }
        }
        if (st.floatingSelection) {
          drag = {
            kind: 'moveSelection',
            startPt: rawPt,
            origX: st.floatingSelection.x,
            origY: st.floatingSelection.y,
            origBox: { ...b },
            origLasso: st.lassoPoints.map((p) => ({ ...p })),
          };
          return;
        }
      }
      commitFloatingSelection();
      st.lassoPoints = st.selectMode === 'lasso' ? [rawPt] : [];
      st.selectionBox = null;
      drag = { kind: st.selectMode === 'lasso' ? 'lassoSelect' : 'selectBox', start: rawPt };
      redrawOverlay();
      return;
    }

    // 3D Doodle or 3D object pick/drag
    if (st.tab === 'shapes3d') {
      if (st.doodleMode) {
        drag = { kind: 'doodle3d', mode: st.doodleMode, points: [rawPt] };
        return;
      }
      const picked = scene3d.pickAtClientPoint(e.clientX, e.clientY);
      if (picked) {
        drag = { kind: 'move3d', lastX: e.clientX, lastY: e.clientY };
        renderRight();
        return;
      }
    }

    // Stickers tab
    if (st.tab === 'stickers') {
      const picked = scene3d.pickAtClientPoint(e.clientX, e.clientY);
      const stk = createStickerCanvas(activeStickerObj());
      if (picked) {
        scene3d.updateSelectedMaterial({ stickerCanvas: stk });
        toast(`Applied sticker onto ${picked.name}`);
        return;
      }
      const sz = st.stickerSize;
      activeCtx().drawImage(stk, rawPt.x - sz / 2, rawPt.y - sz / 2, sz, sz);
      pushHistory();
      return;
    }

    // Text tab (2D text stamp)
    if (st.tab === 'text' && st.textMode === '2d') {
      const txt = st.textValue.trim();
      if (!txt) return;
      const lctx = activeCtx();
      lctx.save();
      const weight = st.textBold ? 'bold ' : '';
      const italic = st.textItalic ? 'italic ' : '';
      lctx.font = `${italic}${weight}${st.textSize}px ${st.textFont}`;
      lctx.textBaseline = 'middle';
      lctx.textAlign = 'center';
      if (st.textBg) {
        const metrics = lctx.measureText(txt);
        const pad = 14;
        lctx.fillStyle = 'rgba(20,24,35,0.82)';
        lctx.fillRect(rawPt.x - metrics.width / 2 - pad, rawPt.y - st.textSize * 0.65, metrics.width + pad * 2, st.textSize * 1.3);
      }
      lctx.fillStyle = st.color;
      lctx.fillText(txt, rawPt.x, rawPt.y);
      if (st.textUnderline) {
        const w = lctx.measureText(txt).width;
        lctx.strokeStyle = st.color;
        lctx.lineWidth = Math.max(2, st.textSize * 0.06);
        lctx.beginPath();
        lctx.moveTo(rawPt.x - w / 2, rawPt.y + st.textSize * 0.45);
        lctx.lineTo(rawPt.x + w / 2, rawPt.y + st.textSize * 0.45);
        lctx.stroke();
      }
      lctx.restore();
      pushHistory();
      return;
    }

    // 2D Shapes
    if (st.tab === 'shapes2d') {
      drag = { kind: 'shape2d', start: rawPt, cur: rawPt };
      return;
    }

    // Markup / Brushes tab: Redact, Spot Heal, or Brushes
    if (st.tab === 'brushes' && st.markupMode === 'redact') {
      drag = { kind: 'redactBox', start: rawPt, cur: rawPt };
      return;
    }

    if (st.tab === 'brushes' && st.markupMode === 'heal') {
      applySpotHeal(activeCtx(), rawPt.x, rawPt.y, st.healSize);
      compositeLayersToPaint();
      drag = { kind: 'heal', last: rawPt };
      return;
    }

    // Fill bucket
    if (st.brushId === 'fill') {
      const lctx = activeCtx();
      if (st.textureId !== 'none') {
        const pat = lctx.createPattern(createProceduralTextureCanvas(st.textureId, st.color), 'repeat');
        if (pat) {
          lctx.fillStyle = pat;
          lctx.fillRect(0, 0, st.canvasW, st.canvasH);
          pushHistory();
        }
        return;
      }
      if (floodFillCanvas(lctx, rawPt.x, rawPt.y, st.color, 32)) {
        pushHistory();
      }
      return;
    }

    const pt = snapPointToRuler(st.ruler, rawPt);
    if (e.shiftKey) {
      drag = { kind: 'straightBrush', start: pt, cur: pt };
      return;
    }
    drag = { kind: 'brush', last: pt };
    paintBrushSegment(activeCtx(), st.brushId, pt, pt, {
      size: st.brushSize,
      opacity: st.opacity,
      color: st.color,
      transparentCanvas: st.transparentCanvas || st.layers.length > 1,
    });
    compositeLayersToPaint();
  });

  overlayCanvas.addEventListener('pointermove', (e) => {
    const rawPt = canvasCoords(e);
    st.cursorPos = { x: Math.max(0, Math.min(st.canvasW, Math.round(rawPt.x))), y: Math.max(0, Math.min(st.canvasH, Math.round(rawPt.y))) };
    renderHud();

    // Update hover cursor dynamically
    if (!drag) {
      if (st.spaceDown) {
        overlayCanvas.style.cursor = 'grab';
      } else if (st.ruler.visible && hitTestRuler(st.ruler, rawPt)) {
        overlayCanvas.style.cursor = 'move';
      } else if (st.tab === 'crop' && !st.selectMode) {
        const hitRadius = Math.max(14, Math.min(st.canvasW, st.canvasH) * 0.025);
        overlayCanvas.style.cursor = cropCursorForHandle(hitTestCropHandle(st.cropBox, rawPt, hitRadius));
      } else if ((st.selectMode === 'rect' || st.selectMode === 'lasso') && st.selectionBox) {
        const b = st.selectionBox;
        overlayCanvas.style.cursor = rawPt.x >= b.x && rawPt.x <= b.x + b.w && rawPt.y >= b.y && rawPt.y <= b.y + b.h ? 'move' : 'crosshair';
      } else {
        overlayCanvas.style.cursor = st.is3DView ? 'grab' : 'crosshair';
      }
      return;
    }

    if (drag.kind === 'pan') {
      st.panX = drag.origPanX + (e.clientX - drag.startX);
      st.panY = drag.origPanY + (e.clientY - drag.startY);
      updateStageTransform();
      return;
    }
    if (drag.kind === 'orbit3d') {
      scene3d.orbitBy(e.clientX - drag.lastX, e.clientY - drag.lastY);
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      return;
    }
    if (drag.kind === 'move3d') {
      scene3d.moveSelectedByClientDelta(e.clientX - drag.lastX, e.clientY - drag.lastY);
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      return;
    }
    if (drag.kind === 'ruler') {
      st.ruler.x = drag.origX + (rawPt.x - drag.startPt.x);
      st.ruler.y = drag.origY + (rawPt.y - drag.startPt.y);
      redrawOverlay();
      return;
    }
    if (drag.kind === 'cropHandle') {
      st.cropBox = updateCropBox(
        drag.origBox, drag.handle,
        rawPt.x - drag.startPt.x, rawPt.y - drag.startPt.y,
        st.canvasW, st.canvasH, numericCropAspect(),
      );
      redrawOverlay();
      return;
    }
    if (drag.kind === 'cropNew') {
      const dx = rawPt.x - drag.startPt.x;
      const dy = rawPt.y - drag.startPt.y;
      let w = Math.max(24, Math.abs(dx));
      let h = Math.max(24, Math.abs(dy));
      const ratio = numericCropAspect();
      if (ratio) h = Math.max(24, Math.round(w / ratio));
      const x = dx < 0 ? Math.max(0, drag.startPt.x - w) : drag.startPt.x;
      const y = dy < 0 ? Math.max(0, drag.startPt.y - h) : drag.startPt.y;
      st.cropBox = { x: Math.round(x), y: Math.round(y), w: Math.round(Math.min(st.canvasW - x, w)), h: Math.round(Math.min(st.canvasH - y, h)) };
      redrawOverlay();
      return;
    }
    if (drag.kind === 'moveSelection' && st.floatingSelection) {
      const dx = rawPt.x - drag.startPt.x;
      const dy = rawPt.y - drag.startPt.y;
      st.floatingSelection.x = Math.round(drag.origX + dx);
      st.floatingSelection.y = Math.round(drag.origY + dy);
      st.selectionBox = { ...drag.origBox, x: Math.round(drag.origBox.x + dx), y: Math.round(drag.origBox.y + dy) };
      if (drag.origLasso.length) st.lassoPoints = drag.origLasso.map((p) => ({ x: p.x + dx, y: p.y + dy }));
      compositeLayersToPaint();
      redrawOverlay();
      return;
    }
    if (drag.kind === 'straightBrush') {
      drag.cur = snapPointToRuler(st.ruler, rawPt);
      redrawOverlay();
      paintBrushSegment(overlayCtx, st.brushId, drag.start, drag.cur, {
        size: st.brushSize,
        opacity: st.opacity,
        color: st.color,
        transparentCanvas: false,
      });
      return;
    }
    if (drag.kind === 'brush') {
      const pt = snapPointToRuler(st.ruler, rawPt);
      paintBrushSegment(activeCtx(), st.brushId, drag.last, pt, {
        size: st.brushSize,
        opacity: st.opacity,
        color: st.color,
        transparentCanvas: st.transparentCanvas || st.layers.length > 1,
      });
      drag.last = pt;
      compositeLayersToPaint();
      return;
    }
    if (drag.kind === 'heal') {
      if (Math.hypot(rawPt.x - drag.last.x, rawPt.y - drag.last.y) >= Math.max(6, st.healSize * 0.45)) {
        applySpotHeal(activeCtx(), rawPt.x, rawPt.y, st.healSize);
        drag.last = rawPt;
        compositeLayersToPaint();
      }
      return;
    }
    if (drag.kind === 'redactBox') {
      drag.cur = rawPt;
      redrawOverlay();
      const x = Math.min(drag.start.x, rawPt.x);
      const y = Math.min(drag.start.y, rawPt.y);
      const w = Math.abs(rawPt.x - drag.start.x);
      const h = Math.abs(rawPt.y - drag.start.y);
      overlayCtx.save();
      overlayCtx.fillStyle = st.redactMode === 'blackout' ? 'rgba(12,14,20,0.85)' : 'rgba(242,181,68,0.22)';
      overlayCtx.strokeStyle = '#f2b544';
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.fillRect(x, y, w, h);
      overlayCtx.strokeRect(x, y, w, h);
      overlayCtx.restore();
      return;
    }
    if (drag.kind === 'shape2d') {
      drag.cur = rawPt;
      redrawOverlay();
      draw2DShape(overlayCtx, st.shape2d, drag.start.x, drag.start.y, rawPt.x, rawPt.y, {
        fillColor: st.color,
        strokeColor: st.strokeColor,
        strokeWidth: st.shapeStrokeWidth,
        opacity: st.opacity,
        filled: st.shapeFilled,
        stroked: st.shapeStroked,
      });
      return;
    }
    if (drag.kind === 'doodle3d') {
      const prev = drag.points[drag.points.length - 1];
      if (Math.hypot(rawPt.x - prev.x, rawPt.y - prev.y) >= 6) {
        drag.points.push(rawPt);
        clearOverlay();
        overlayCtx.save();
        overlayCtx.strokeStyle = st.color;
        overlayCtx.lineWidth = Math.max(4, st.brushSize * 0.6);
        overlayCtx.lineCap = 'round';
        overlayCtx.lineJoin = 'round';
        overlayCtx.beginPath();
        drag.points.forEach((p, idx) => (idx === 0 ? overlayCtx.moveTo(p.x, p.y) : overlayCtx.lineTo(p.x, p.y)));
        overlayCtx.stroke();
        overlayCtx.restore();
      }
      return;
    }
    if (drag.kind === 'lassoSelect') {
      const prev = st.lassoPoints[st.lassoPoints.length - 1];
      if (!prev || Math.hypot(rawPt.x - prev.x, rawPt.y - prev.y) >= 5) {
        st.lassoPoints.push(rawPt);
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of st.lassoPoints) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        st.selectionBox = { x: Math.round(minX), y: Math.round(minY), w: Math.max(8, Math.round(maxX - minX)), h: Math.max(8, Math.round(maxY - minY)) };
        redrawOverlay();
      }
      return;
    }
    if (drag.kind === 'selectBox' || drag.kind === 'magicBox') {
      st.selectionBox = {
        x: Math.min(drag.start.x, rawPt.x),
        y: Math.min(drag.start.y, rawPt.y),
        w: Math.max(8, Math.abs(rawPt.x - drag.start.x)),
        h: Math.max(8, Math.abs(rawPt.y - drag.start.y)),
      };
      redrawOverlay();
      return;
    }
    if (drag.kind === 'magicStroke') {
      drag.stroke.points.push(rawPt);
      redrawOverlay();
    }
  });

  const finishDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'brush' || d.kind === 'heal') {
      pushHistory();
    } else if (d.kind === 'straightBrush') {
      paintBrushSegment(activeCtx(), st.brushId, d.start, d.cur, {
        size: st.brushSize,
        opacity: st.opacity,
        color: st.color,
        transparentCanvas: st.transparentCanvas || st.layers.length > 1,
      });
      redrawOverlay();
      pushHistory();
    } else if (d.kind === 'redactBox') {
      const box = {
        x: Math.min(d.start.x, d.cur.x),
        y: Math.min(d.start.y, d.cur.y),
        w: Math.abs(d.cur.x - d.start.x),
        h: Math.abs(d.cur.y - d.start.y),
      };
      if (box.w >= 4 && box.h >= 4) {
        applyRedactRegion(activeCtx(), box, st.redactMode, st.redactStrength);
        pushHistory();
      }
      redrawOverlay();
    } else if (d.kind === 'shape2d') {
      redrawOverlay();
      draw2DShape(activeCtx(), st.shape2d, d.start.x, d.start.y, d.cur.x, d.cur.y, {
        fillColor: st.color,
        strokeColor: st.strokeColor,
        strokeWidth: st.shapeStrokeWidth,
        opacity: st.opacity,
        filled: st.shapeFilled,
        stroked: st.shapeStroked,
      });
      pushHistory();
    } else if (d.kind === 'doodle3d') {
      clearOverlay();
      if (d.points.length >= 3) {
        const rec = scene3d.addDoodle(d.mode, d.points, st.color, st.finish, st.brushSize);
        st.doodleMode = null;
        renderRight();
        toast(`Created 3D doodle (${rec.name}) — toggle 3D View to orbit!`);
      }
    } else if (d.kind === 'cropHandle' || d.kind === 'cropNew') {
      renderRight();
    } else if (d.kind === 'selectBox' || d.kind === 'lassoSelect' || d.kind === 'magicBox') {
      renderRight();
    } else if (d.kind === 'moveSelection') {
      renderRight();
    }
  };
  overlayCanvas.addEventListener('pointerup', finishDrag);
  overlayCanvas.addEventListener('pointercancel', finishDrag);
  overlayCanvas.addEventListener('pointerleave', () => {
    st.cursorPos = null;
    renderHud();
  });

  overlayCanvas.addEventListener('wheel', (e) => {
    if (st.is3DView) {
      e.preventDefault();
      scene3d.zoomBy(e.deltaY);
      return;
    }
    const rawPt = canvasCoords(e);
    if (st.ruler.visible && hitTestRuler(st.ruler, rawPt)) {
      e.preventDefault();
      st.ruler.angle = ((st.ruler.angle + (e.deltaY > 0 ? 3 : -3)) % 360 + 360) % 360;
      redrawOverlay();
      renderRight();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const next = Math.max(0.25, Math.min(4, st.zoom * (e.deltaY < 0 ? 1.12 : 0.89)));
      st.zoom = Math.round(next * 100) / 100;
      updateStageTransform();
      renderHud();
    }
  }, { passive: false });

  // ---------- Keyboard Shortcuts & Clipboard Paste ----------

  const onKeyDown = (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.code === 'Space' && !st.spaceDown) {
      st.spaceDown = true;
      overlayCanvas.style.cursor = 'grab';
      e.preventDefault();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'c') {
      e.preventDefault();
      void copyImageToClipboard();
      return;
    }
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      st.selectMode = 'rect';
      st.selectionBox = { x: 0, y: 0, w: st.canvasW, h: st.canvasH };
      redrawOverlay();
      renderLeft();
      renderRight();
      return;
    }
    if (e.key === 'Enter' && st.tab === 'crop' && st.cropBox) {
      e.preventDefault();
      applyInteractiveCrop();
      return;
    }
    if (e.key === 'Escape') {
      if (st.floatingSelection) commitFloatingSelection();
      if (st.selectMode) {
        st.selectMode = null;
        st.selectionBox = null;
        st.lassoPoints = [];
        st.magicStrokes = [];
        redrawOverlay();
        renderLeft();
        renderRight();
      } else if (st.tab === 'crop') {
        st.cropRatio = 'free';
        st.cropBox = makeCenteredCropBox(st.canvasW, st.canvasH, 'free');
        st.adj.straighten = 0;
        redrawOverlay();
        renderStage();
        renderRight();
      }
      return;
    }
    if (e.key.toLowerCase() === 'x') {
      const tmp = st.color;
      st.color = st.strokeColor;
      st.strokeColor = tmp;
      renderLeft();
      return;
    }
    if (e.key === '+' || e.key === '=') {
      st.zoom = Math.min(4, Math.round(st.zoom * 1.2 * 100) / 100);
      updateStageTransform();
      renderHud();
      return;
    }
    if (e.key === '-') {
      st.zoom = Math.max(0.25, Math.round(st.zoom * 0.85 * 100) / 100);
      updateStageTransform();
      renderHud();
      return;
    }
    if (e.key === '0') {
      st.zoom = 1;
      st.panX = 0;
      st.panY = 0;
      updateStageTransform();
      renderHud();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (st.selectionBox) {
        e.preventDefault();
        if (st.floatingSelection) {
          st.floatingSelection = null;
        } else {
          clearSelectionPixelsFromActiveLayer();
        }
        st.selectionBox = null;
        st.lassoPoints = [];
        redrawOverlay();
        pushHistory();
        renderRight();
      } else if (st.tab === 'shapes3d' && scene3d.getSelected()) {
        e.preventDefault();
        scene3d.deleteSelected();
        renderLeft();
        renderRight();
      }
    }
  };

  const onKeyUp = (e) => {
    if (e.code === 'Space') {
      st.spaceDown = false;
      overlayCanvas.style.cursor = 'crosshair';
    }
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('paste', pasteFromClipboardEvent);

  // ---------- Stage Wrapper & Transform Helpers ----------

  let stageWrapEl = null;

  function updateStageTransform() {
    if (!stageWrapEl) return;
    stageWrapEl.style.transform = `translate(${st.panX}px, ${st.panY}px) scale(${st.zoom})`;
  }

  // ---------- Renderers ----------

  function selectTab(tabId) {
    commitFloatingSelection();
    st.tab = tabId;
    st.selectMode = null;
    st.selectionBox = null;
    st.lassoPoints = [];
    st.doodleMode = null;
    if (tabId === 'crop') {
      st.cropBox = makeCenteredCropBox(st.canvasW, st.canvasH, st.cropRatio);
    }
    redrawOverlay();
    renderTopBar();
    renderLeft();
    renderStage();
    renderRight();
  }

  function renderTopBar() {
    fill(topBar,
      h('div.st3-group',
        h('h1.st3-title', icon('palette'), 'Photo Studio'), cols.focusButton,
        h('div.p3d-tabbar',
          ...TOOL_TABS.map((t) =>
            h('button.st3-pill' + (st.tab === t.id ? '.active' : ''), {
              type: 'button',
              'aria-pressed': String(st.tab === t.id),
              onclick: () => selectTab(t.id),
            }, icon(t.icon), t.label),
          ),
        ),
      ),
      h('div.st3-group',
        h('button.btn.small', { type: 'button', title: 'Undo (Ctrl+Z)', disabled: st.historyIdx <= 0, onclick: undo }, 'Undo'),
        h('button.btn.small', { type: 'button', title: 'Redo (Ctrl+Y)', disabled: st.historyIdx >= st.history.length - 1, onclick: redo }, 'Redo'),
        h('button.btn.small' + (st.comparing ? '.primary' : ''), {
          type: 'button',
          title: 'Compare original vs edited',
          disabled: !st.originalSnap,
          onpointerdown: () => { st.comparing = true; renderStage(); renderTopBar(); },
          onpointerup: () => { st.comparing = false; renderStage(); renderTopBar(); },
          onpointerleave: () => { if (st.comparing) { st.comparing = false; renderStage(); renderTopBar(); } },
        }, 'Compare'),
        h('button.btn.small', { type: 'button', title: 'Copy image to clipboard (Ctrl+C)', onclick: () => void copyImageToClipboard() }, 'Copy'),
        h('button.btn.small' + (st.is3DView ? '.primary' : ''), {
          type: 'button',
          title: 'Orbit the canvas in 3D space',
          onclick: () => {
            st.is3DView = !st.is3DView;
            scene3d.set3DView(st.is3DView);
            redrawOverlay();
            renderTopBar();
            renderStage();
          },
        }, icon('cube'), st.is3DView ? '3D: On' : '3D View'),
        h('button.btn.small', { type: 'button', title: 'Replay edit history', disabled: st.history.length < 2 || st.replaying, onclick: replayHistory }, 'Replay'),
        h('button.btn.small.open-image', { type: 'button', onclick: () => fileInput.click() }, 'Open'),
        st.source?.kind === 'library'
          ? h('button.btn.small', { type: 'button', disabled: st.exporting, onclick: () => exportImage({ saveBesideOriginal: true }) }, 'Save Copy')
          : null,
        scene3d.items.length
          ? h('button.btn.small', { type: 'button', onclick: exportGlb }, '.GLB')
          : null,
        h('button.btn.small.primary', { type: 'button', disabled: st.exporting, onclick: () => exportImage() },
          st.exporting ? 'Exporting…' : `Export ${st.format.toUpperCase()}`,
        ),
      ),
    );
    // The tab strip is replaced after edits. Keep its active tool in view on narrow screens.
    const tabs = topBar.querySelector('.p3d-tabbar');
    const active = tabs.querySelector('.active');
    if (active && tabs.scrollWidth > tabs.clientWidth) {
      tabs.scrollLeft = active.offsetLeft - (tabs.clientWidth - active.offsetWidth) / 2;
    }
  }

  function renderHud() {
    const active = activeLayer();
    fill(hud,
      h('div.p3d-hud-group',
        h('span.p3d-hud-chip', `${st.canvasW} × ${st.canvasH} px`),
        st.cursorPos ? h('span.p3d-hud-chip', `${st.cursorPos.x}, ${st.cursorPos.y}`) : null,
        active ? h('span.p3d-hud-chip', `Layer: ${active.name}`) : null,
      ),
      h('div.p3d-hud-group',
        h('button.btn.small' + (st.ruler.visible ? '.primary' : ''), {
          type: 'button',
          title: 'Toggle straight-edge ruler (drag to move, scroll on ruler to rotate)',
          onclick: () => {
            st.ruler.visible = !st.ruler.visible;
            if (st.ruler.visible) { st.ruler.x = st.canvasW / 2; st.ruler.y = st.canvasH / 2; }
            redrawOverlay();
            renderHud();
            renderRight();
          },
        }, st.ruler.visible ? 'Ruler: On' : 'Ruler'),
        h('button.btn.small', {
          type: 'button',
          title: 'Zoom out (-)',
          onclick: () => { st.zoom = Math.max(0.25, Math.round(st.zoom * 0.85 * 100) / 100); updateStageTransform(); renderHud(); },
        }, '−'),
        h('button.btn.small', {
          type: 'button',
          title: 'Reset zoom to 100% (0)',
          onclick: () => { st.zoom = 1; st.panX = 0; st.panY = 0; updateStageTransform(); renderHud(); },
        }, `${Math.round(st.zoom * 100)}%`),
        h('button.btn.small', {
          type: 'button',
          title: 'Zoom in (+)',
          onclick: () => { st.zoom = Math.min(4, Math.round(st.zoom * 1.2 * 100) / 100); updateStageTransform(); renderHud(); },
        }, '+'),
      ),
    );
  }

  function renderLeft() {
    const active = activeLayer();
    fill(leftPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Selection & Quick Tools'),
        h('div.st3-grid2',
          h('button.btn.small' + (st.selectMode === 'rect' ? '.primary' : ''), {
            type: 'button',
            onclick: () => {
              commitFloatingSelection();
              st.selectMode = st.selectMode === 'rect' ? null : 'rect';
              st.selectionBox = null;
              st.lassoPoints = [];
              redrawOverlay();
              renderLeft();
              renderRight();
            },
          }, 'Rect Select'),
          h('button.btn.small' + (st.selectMode === 'lasso' ? '.primary' : ''), {
            type: 'button',
            onclick: () => {
              commitFloatingSelection();
              st.selectMode = st.selectMode === 'lasso' ? null : 'lasso';
              st.selectionBox = null;
              st.lassoPoints = [];
              redrawOverlay();
              renderLeft();
              renderRight();
            },
          }, 'Lasso'),
          h('button.btn.small' + (st.selectMode === 'magic' ? '.primary' : ''), {
            type: 'button',
            onclick: () => {
              commitFloatingSelection();
              st.selectMode = st.selectMode === 'magic' ? null : 'magic';
              st.magicStep = 'box';
              st.magicStrokes = [];
              st.selectionBox = null;
              redrawOverlay();
              renderLeft();
              renderRight();
            },
          }, 'Magic Select'),
          h('button.btn.small' + (st.eyedropper ? '.primary' : ''), {
            type: 'button',
            onclick: () => { st.eyedropper = !st.eyedropper; renderLeft(); },
          }, 'Eyedropper'),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', `Layers (${st.layers.length})`),
        h('div.st3-grid2', { style: { marginBottom: '6px' } },
          h('button.btn.small', {
            type: 'button',
            onclick: () => {
              commitFloatingSelection();
              const l = createLayer();
              st.layers.push(l);
              st.activeLayerId = l.id;
              pushHistory();
              renderAll();
            },
          }, '+ Layer'),
          h('button.btn.small', {
            type: 'button',
            onclick: () => layerFileInput.click(),
          }, '+ Image Layer'),
        ),
        h('div.obs-list',
          ...[...st.layers].reverse().map((l) => {
            const idx = st.layers.indexOf(l);
            return h('div.p3d-layer-row' + (l.id === st.activeLayerId ? '.active' : ''), {
              onclick: () => {
                commitFloatingSelection();
                st.activeLayerId = l.id;
                renderLeft();
                renderHud();
              },
            },
              h('button.st3-mini-btn', {
                type: 'button',
                title: l.visible ? 'Hide layer' : 'Show layer',
                onclick: (e) => {
                  e.stopPropagation();
                  l.visible = !l.visible;
                  compositeLayersToPaint();
                  renderLeft();
                },
              }, l.visible ? '👁' : '◌'),
              h('span.p3d-layer-name', l.name),
              idx < st.layers.length - 1
                ? h('button.st3-mini-btn', {
                    type: 'button',
                    title: 'Move layer up',
                    onclick: (e) => {
                      e.stopPropagation();
                      const next = st.layers[idx + 1];
                      st.layers[idx + 1] = l;
                      st.layers[idx] = next;
                      pushHistory();
                      renderLeft();
                    },
                  }, '↑')
                : null,
              idx > 0
                ? h('button.st3-mini-btn', {
                    type: 'button',
                    title: 'Merge down',
                    onclick: (e) => {
                      e.stopPropagation();
                      const below = st.layers[idx - 1];
                      const bctx = below.canvas.getContext('2d');
                      bctx.save();
                      bctx.globalAlpha = l.opacity / 100;
                      bctx.drawImage(l.canvas, 0, 0);
                      bctx.restore();
                      st.layers.splice(idx, 1);
                      st.activeLayerId = below.id;
                      pushHistory();
                      renderAll();
                    },
                  }, '⤵')
                : null,
              st.layers.length > 1
                ? h('button.st3-mini-btn', {
                    type: 'button',
                    title: 'Delete layer',
                    onclick: (e) => {
                      e.stopPropagation();
                      st.layers.splice(idx, 1);
                      st.activeLayerId = st.layers[Math.max(0, idx - 1)].id;
                      pushHistory();
                      renderAll();
                    },
                  }, '×')
                : null,
            );
          }),
        ),
        active
          ? sliderRow('Layer opacity (%)', active.opacity, 0, 100, 1, (v) => {
              active.opacity = v;
              compositeLayersToPaint();
            })
          : null,
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Color Palette'),
        h('div.p3d-swatches',
          ...PAINT3D_SWATCHES.map((hex) =>
            h('button.p3d-swatch' + (st.color.toLowerCase() === hex ? '.active' : ''), {
              type: 'button',
              title: hex,
              style: { background: hex },
              onclick: () => {
                st.color = hex;
                if (st.tab === 'shapes3d' && scene3d.getSelected()) {
                  scene3d.updateSelectedMaterial({ color: hex });
                }
                renderLeft();
                renderRight();
              },
            }),
          ),
        ),
        h('div.p3d-color-pair',
          h('label.st3-field', { style: { flex: '1' } }, h('span', 'Color 1'), h('input', {
            type: 'color',
            value: st.color,
            oninput: (e) => {
              st.color = e.target.value;
              if (st.tab === 'shapes3d' && scene3d.getSelected()) scene3d.updateSelectedMaterial({ color: st.color });
              renderLeft();
            },
          })),
          h('button.btn.small', {
            type: 'button',
            title: 'Swap Color 1 & Color 2 (X)',
            onclick: () => { const t = st.color; st.color = st.strokeColor; st.strokeColor = t; renderLeft(); },
          }, '⇄'),
          h('label.st3-field', { style: { flex: '1' } }, h('span', 'Color 2'), h('input', {
            type: 'color',
            value: st.strokeColor,
            oninput: (e) => { st.strokeColor = e.target.value; },
          })),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', `3D Objects (${scene3d.items.length})`),
        scene3d.items.length
          ? h('div.obs-list',
              ...scene3d.items.map((item) =>
                h('div.obs-row' + (item.id === scene3d.selectedId ? '.active' : ''), {
                  onclick: () => { scene3d.selectedId = item.id; scene3d.render(); st.tab = 'shapes3d'; renderAll(); },
                },
                  h('span.obs-row-name', item.name),
                  h('button.st3-mini-btn', {
                    type: 'button',
                    onclick: (e) => {
                      e.stopPropagation();
                      scene3d.selectedId = item.id;
                      scene3d.deleteSelected();
                      renderLeft();
                      renderRight();
                    },
                  }, '×'),
                ),
              ),
            )
          : h('p.muted.small', { style: { margin: '0' } }, 'Add 3D shapes, doodles, or models from the 3D shapes tab.'),
      ),
    );
  }

  function renderStage() {
    const filter = st.comparing ? 'none' : buildCssFilter(st.adj);
    const deg = st.comparing ? 0 : (st.adj.straighten || 0);
    const straightenScale = computeStraightenScale(st.canvasW, st.canvasH, deg);
    const paintTransform = Math.abs(deg) > 0.05 ? `scale(${straightenScale.toFixed(4)}) rotate(${deg}deg)` : 'none';

    paintCanvas.style.display = st.is3DView || !st.showCanvas || st.comparing ? 'none' : 'block';
    paintCanvas.style.filter = filter;
    paintCanvas.style.transform = paintTransform;
    webglCanvas.style.display = !st.comparing && (scene3d.items.length || st.is3DView) ? 'block' : 'none';

    let compareCanvas = null;
    if (st.comparing && st.originalSnap) {
      compareCanvas = document.createElement('canvas');
      compareCanvas.width = st.originalSnap.width;
      compareCanvas.height = st.originalSnap.height;
      compareCanvas.className = 'p3d-canvas';
      compareCanvas.getContext('2d').drawImage(st.originalSnap, 0, 0);
    }

    stageWrapEl = h('div.p3d-canvas-wrap' + (st.transparentCanvas ? '.checker' : ''), {
      ondragover: (e) => e.preventDefault(),
      ondrop: (e) => {
        e.preventDefault();
        const f = e.dataTransfer?.files?.[0];
        if (f) void loadLocalImageFile(f, false);
      },
    },
      compareCanvas,
      paintCanvas,
      webglCanvas,
      overlayCanvas,
      !st.comparing && st.adj.vignette > 0 && !st.is3DView
        ? h('div.stp-vignette', { style: { opacity: String(st.adj.vignette / 100) } })
        : null,
      st.comparing ? h('span.stp-before-pill', 'ORIGINAL (Before)') : null,
      st.is3DView ? h('span.stp-before-pill', '3D VIEW · Drag to orbit · Scroll to zoom · Shift+Drag to move object') : null,
    );
    stageWrapEl.style.setProperty('--p3d-ar', String(st.canvasW / Math.max(1, st.canvasH)));
    updateStageTransform();

    fill(viewport, stageWrapEl);
    redrawOverlay();
    scene3d.render();
  }

  function sliderRow(label, value, min, max, step, onInput) {
    const valEl = h('span.stp-val', String(value));
    const inp = h('input.stp-range', {
      type: 'range',
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(value),
      oninput: () => {
        valEl.textContent = inp.value;
        onInput(Number(inp.value));
      },
    });
    return h('label.stp-slider', h('div.stp-slider-head', h('span', label), valEl), inp);
  }

  function renderLightingWheel() {
    const wheel = h('div.p3d-light-wheel', { title: 'Drag to move 3D light direction' });
    const dot = h('div.p3d-light-dot');
    const syncDot = () => {
      const rad = (st.lightAngle * Math.PI) / 180;
      const r = 44;
      dot.style.left = `${50 + Math.cos(rad) * r}%`;
      dot.style.top = `${50 + Math.sin(rad) * r}%`;
    };
    syncDot();
    const updateFromEvent = (e) => {
      const rect = wheel.getBoundingClientRect();
      const dx = e.clientX - (rect.left + rect.width / 2);
      const dy = e.clientY - (rect.top + rect.height / 2);
      st.lightAngle = Math.round((Math.atan2(dy, dx) * 180) / Math.PI);
      scene3d.setLightWheel(st.lightAngle, st.lightElevation);
      syncDot();
    };
    let active = false;
    wheel.addEventListener('pointerdown', (e) => {
      active = true;
      wheel.setPointerCapture(e.pointerId);
      updateFromEvent(e);
    });
    wheel.addEventListener('pointermove', (e) => { if (active) updateFromEvent(e); });
    wheel.addEventListener('pointerup', () => { active = false; });
    wheel.append(dot);
    return wheel;
  }

  function renderRight() {
    // Active selection / Magic Select contextual panel takes priority
    if (st.selectMode === 'magic') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Magic Select'),
          h('p.muted.small', st.magicStep === 'box'
            ? '1. Drag a box tightly around the subject you want to cut out, then click Next.'
            : '2. Optionally paint Add (green) or Remove (red) strokes to refine edges, then click Done.'),
          st.magicStep === 'box'
            ? h('button.btn.primary', {
                type: 'button',
                disabled: !st.selectionBox,
                onclick: () => { st.magicStep = 'refine'; renderRight(); },
              }, 'Next → Refine Cutout')
            : h('div', { style: { display: 'grid', gap: '8px' } },
                h('div.st3-grid2',
                  h('button.btn.small' + (st.magicBrush === 'add' ? '.primary' : ''), { type: 'button', onclick: () => { st.magicBrush = 'add'; renderRight(); } }, '+ Add'),
                  h('button.btn.small' + (st.magicBrush === 'remove' ? '.danger' : ''), { type: 'button', onclick: () => { st.magicBrush = 'remove'; renderRight(); } }, '− Remove'),
                ),
                h('label.st3-check',
                  h('input', { type: 'checkbox', checked: st.magicAutofill, onchange: (e) => { st.magicAutofill = e.target.checked; } }),
                  'Autofill background behind subject',
                ),
                h('button.btn.primary', { type: 'button', onclick: finishMagicSelect }, 'Done · Extract Cutout'),
              ),
          h('button.btn.small', {
            type: 'button',
            onclick: () => { st.selectMode = null; st.selectionBox = null; st.magicStrokes = []; redrawOverlay(); renderLeft(); renderRight(); },
          }, 'Cancel'),
        ),
      );
      return;
    }

    if (st.selectMode === 'rect' || st.selectMode === 'lasso') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', st.selectMode === 'lasso' ? 'Free-Form Lasso' : 'Rectangle Selection'),
          h('p.muted.small', st.selectionBox
            ? `Selected ${Math.round(st.selectionBox.w)}×${Math.round(st.selectionBox.h)} px. Drag inside to move pixels.`
            : st.selectMode === 'lasso'
              ? 'Draw a freehand loop around the area you want to select.'
              : 'Drag a rectangle on the canvas to select a region.'),
          h('div.st3-grid2',
            h('button.btn.small.primary', { type: 'button', disabled: !st.selectionBox, onclick: applyCropToSelection }, 'Crop to Selection'),
            h('button.btn.small', { type: 'button', disabled: !st.selectionBox, onclick: () => void copyImageToClipboard() }, 'Copy Selection'),
            h('button.btn.small', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                const c = extractSelectionCanvas();
                if (!c) return;
                st.clipboardCutout = c;
                clearSelectionPixelsFromActiveLayer();
                st.selectionBox = null;
                st.lassoPoints = [];
                redrawOverlay();
                pushHistory();
                renderRight();
                toast('Cut selection (press Ctrl+V to paste)');
              },
            }, 'Cut'),
            h('button.btn.small', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                if (!st.selectionBox) return;
                applyRedactRegion(activeCtx(), st.selectionBox, 'pixelate', 14);
                pushHistory();
                toast('Pixelated selection');
              },
            }, 'Pixelate'),
            h('button.btn.small', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                const c = extractSelectionCanvas();
                if (!c) return;
                const id = `sel_${Date.now().toString(36)}`;
                st.customStickers.push({ id, label: 'Selection', image: c, url: c.toDataURL('image/png') });
                st.stickerId = id;
                st.tab = 'stickers';
                st.selectMode = null;
                st.selectionBox = null;
                redrawOverlay();
                renderAll();
                toast('Saved selection as Sticker');
              },
            }, 'Make Sticker'),
            h('button.btn.small', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                const c = extractSelectionCanvas();
                if (!c) return;
                scene3d.addCutoutSticker3D(c, '3D Cutout');
                st.selectMode = null;
                st.selectionBox = null;
                st.tab = 'shapes3d';
                redrawOverlay();
                renderAll();
                toast('Converted selection into a 3D cutout');
              },
            }, 'Make 3D'),
            h('button.btn.small.danger', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                if (st.floatingSelection) st.floatingSelection = null;
                else clearSelectionPixelsFromActiveLayer();
                st.selectionBox = null;
                st.lassoPoints = [];
                redrawOverlay();
                pushHistory();
                renderRight();
              },
            }, 'Delete'),
            h('button.btn.small', {
              type: 'button',
              onclick: () => {
                commitFloatingSelection();
                st.selectMode = null;
                st.selectionBox = null;
                st.lassoPoints = [];
                redrawOverlay();
                renderLeft();
                renderRight();
              },
            }, 'Done'),
          ),
        ),
      );
      return;
    }

    // ---------- 1. CROP & TRANSFORM TAB ----------
    if (st.tab === 'crop') {
      const box = st.cropBox ?? makeCenteredCropBox(st.canvasW, st.canvasH, st.cropRatio);
      st.cropBox = box;
      const wInp = h('input.st3-num', {
        type: 'number', value: String(Math.round(box.w)), min: '24', max: String(st.canvasW),
        onchange: () => {
          const nw = Math.max(24, Math.min(st.canvasW - box.x, Number(wInp.value) || box.w));
          st.cropBox = { ...box, w: nw };
          redrawOverlay();
        },
      });
      const hInp = h('input.st3-num', {
        type: 'number', value: String(Math.round(box.h)), min: '24', max: String(st.canvasH),
        onchange: () => {
          const nh = Math.max(24, Math.min(st.canvasH - box.y, Number(hInp.value) || box.h));
          st.cropBox = { ...box, h: nh };
          redrawOverlay();
        },
      });

      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Crop Frame'),
          h('p.muted.small', { style: { margin: '0 0 8px' } }, 'Drag corners or edges on the image to crop. Press Enter to apply.'),
          h('div.st3-grid2',
            h('button.btn.small.primary', { type: 'button', onclick: applyInteractiveCrop }, 'Apply Crop'),
            h('button.btn.small', {
              type: 'button',
              onclick: () => {
                st.cropRatio = 'free';
                st.cropBox = { x: 0, y: 0, w: st.canvasW, h: st.canvasH };
                st.adj.straighten = 0;
                renderStage();
                renderRight();
              },
            }, 'Reset'),
          ),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Aspect Ratio'),
          h('div.stp-presets',
            ...CROP_RATIOS.map(([id, label]) =>
              h('button.st3-pill' + (st.cropRatio === id ? '.active' : ''), {
                type: 'button',
                onclick: () => {
                  st.cropRatio = id;
                  st.cropBox = makeCenteredCropBox(st.canvasW, st.canvasH, id);
                  redrawOverlay();
                  renderRight();
                },
              }, label),
            ),
            h('button.st3-pill', {
              type: 'button',
              title: 'Swap portrait / landscape orientation',
              onclick: () => {
                if (st.cropRatio.includes(':')) {
                  const [a, b] = st.cropRatio.split(':');
                  st.cropRatio = `${b}:${a}`;
                }
                const nw = Math.min(st.canvasW, box.h);
                const nh = Math.min(st.canvasH, box.w);
                st.cropBox = { x: Math.round((st.canvasW - nw) / 2), y: Math.round((st.canvasH - nh) / 2), w: nw, h: nh };
                redrawOverlay();
                renderRight();
              },
            }, '⇄ Swap'),
          ),
          h('div.st3-grid2', { style: { marginTop: '8px' } },
            h('label.st3-field', h('span', 'Crop W (px)'), wInp),
            h('label.st3-field', h('span', 'Crop H (px)'), hInp),
          ),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Rotate, Flip & Straighten'),
          h('div.st3-grid2',
            h('button.btn.small', { type: 'button', onclick: () => transformAllLayers('rotCCW') }, '↺ -90°'),
            h('button.btn.small', { type: 'button', onclick: () => transformAllLayers('rotCW') }, '↻ +90°'),
            h('button.btn.small', { type: 'button', onclick: () => transformAllLayers('flipH') }, 'Flip H'),
            h('button.btn.small', { type: 'button', onclick: () => transformAllLayers('flipV') }, 'Flip V'),
          ),
          sliderRow('Straighten (°)', st.adj.straighten, -45, 45, 0.5, (v) => {
            st.adj.straighten = v;
            renderStage();
          }),
        ),
      );
      return;
    }

    // ---------- 2. MARKUP & PAINT TAB ----------
    if (st.tab === 'brushes') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Markup Mode'),
          h('div.stp-presets',
            ...[['brush', 'Pens & Brushes'], ['redact', 'Redact / Blur'], ['heal', 'Spot Heal']].map(([id, label]) =>
              h('button.st3-pill' + (st.markupMode === id ? '.active' : ''), {
                type: 'button',
                onclick: () => { st.markupMode = id; renderRight(); },
              }, label),
            ),
          ),
        ),
        st.markupMode === 'brush'
          ? h('div.st3-section',
              h('div.st3-section-label', 'Pen / Brush Tool'),
              h('div.stp-presets',
                ...PAINT3D_BRUSHES.map((b) =>
                  h('button.st3-pill' + (st.brushId === b.id ? '.active' : ''), {
                    type: 'button',
                    onclick: () => { st.brushId = b.id; st.brushSize = b.defaultSize; renderRight(); },
                  }, b.label),
                ),
              ),
              sliderRow('Thickness (px)', st.brushSize, 1, 96, 1, (v) => { st.brushSize = v; }),
              sliderRow('Opacity (%)', st.opacity, 5, 100, 1, (v) => { st.opacity = v; }),
              h('p.muted.small', { style: { margin: '4px 0 0' } }, 'Tip: Hold Shift to draw a straight line, or toggle the Ruler below.'),
            )
          : st.markupMode === 'redact'
            ? h('div.st3-section',
                h('div.st3-section-label', 'Snipping Redact Tool'),
                h('p.muted.small', { style: { margin: '0 0 6px' } }, 'Drag a box over emails, faces, keys, or private text to hide it.'),
                h('div.stp-presets',
                  ...[['blackout', 'Blackout'], ['pixelate', 'Pixelate'], ['blur', 'Blur']].map(([id, label]) =>
                    h('button.st3-pill' + (st.redactMode === id ? '.active' : ''), {
                      type: 'button',
                      onclick: () => { st.redactMode = id; renderRight(); },
                    }, label),
                  ),
                ),
                st.redactMode !== 'blackout'
                  ? sliderRow('Strength', st.redactStrength, 4, 36, 1, (v) => { st.redactStrength = v; })
                  : null,
              )
            : h('div.st3-section',
                h('div.st3-section-label', 'Spot Heal / Object Eraser'),
                h('p.muted.small', { style: { margin: '0 0 6px' } }, 'Click or paint over blemishes, dust, or small objects to blend them away.'),
                sliderRow('Heal Brush Size (px)', st.healSize, 6, 64, 1, (v) => { st.healSize = v; }),
              ),
        h('div.st3-section',
          h('div.st3-section-label', 'Straight-Edge Ruler'),
          h('label.st3-check',
            h('input', {
              type: 'checkbox',
              checked: st.ruler.visible,
              onchange: (e) => {
                st.ruler.visible = e.target.checked;
                if (st.ruler.visible) { st.ruler.x = st.canvasW / 2; st.ruler.y = st.canvasH / 2; }
                redrawOverlay();
                renderHud();
                renderRight();
              },
            }),
            'Show Snipping Tool Ruler (snap strokes)',
          ),
          st.ruler.visible
            ? sliderRow('Ruler Angle (°)', Math.round(st.ruler.angle), 0, 180, 1, (v) => {
                st.ruler.angle = v;
                redrawOverlay();
              })
            : null,
        ),
      );
      return;
    }

    // ---------- 3. SHAPES TAB ----------
    if (st.tab === 'shapes2d') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', '2D Shapes & Callouts'),
          h('div.stp-presets',
            ...PAINT3D_2D_SHAPES.map(([id, label]) =>
              h('button.st3-pill' + (st.shape2d === id ? '.active' : ''), {
                type: 'button',
                onclick: () => { st.shape2d = id; renderRight(); },
              }, label),
            ),
          ),
          h('div.st3-grid2', { style: { marginTop: '8px' } },
            h('label.st3-check',
              h('input', { type: 'checkbox', checked: st.shapeFilled, onchange: (e) => { st.shapeFilled = e.target.checked; } }),
              'Fill (Color 1)',
            ),
            h('label.st3-check',
              h('input', { type: 'checkbox', checked: st.shapeStroked, onchange: (e) => { st.shapeStroked = e.target.checked; } }),
              'Outline (Color 2)',
            ),
          ),
          sliderRow('Outline Width', st.shapeStrokeWidth, 1, 32, 1, (v) => { st.shapeStrokeWidth = v; }),
          sliderRow('Opacity (%)', st.opacity, 10, 100, 1, (v) => { st.opacity = v; }),
        ),
      );
      return;
    }

    // ---------- 4. 3D SHAPES TAB ----------
    if (st.tab === 'shapes3d') {
      const sel = scene3d.getSelected();
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', '3D Primitives'),
          h('div.stp-presets',
            ...PAINT3D_3D_PRIMITIVES.map(([id, label]) =>
              h('button.st3-pill', {
                type: 'button',
                onclick: () => {
                  const rec = scene3d.addPrimitive(id, st.color, st.finish);
                  renderLeft();
                  renderRight();
                  renderTopBar();
                  renderStage();
                  toast(`Added 3D ${rec.name}`);
                },
              }, label),
            ),
          ),
        ),
        h('div.st3-section',
          h('div.st3-section-label', '3D Doodle (Draw on canvas)'),
          h('div.stp-presets',
            ...PAINT3D_3D_DOODLES.map(([id, label]) =>
              h('button.st3-pill' + (st.doodleMode === id ? '.active' : ''), {
                type: 'button',
                onclick: () => { st.doodleMode = st.doodleMode === id ? null : id; renderRight(); },
              }, label),
            ),
          ),
        ),
        h('div.st3-section',
          h('div.st3-section-label', '3D Starter Models'),
          h('div.stp-presets',
            ...PAINT3D_3D_MODELS.map(([id, label]) =>
              h('button.st3-pill', {
                type: 'button',
                onclick: () => {
                  const rec = scene3d.addStarterModel(id, st.color, st.finish);
                  renderLeft();
                  renderRight();
                  renderTopBar();
                  renderStage();
                  toast(`Added 3D ${rec.name} model`);
                },
              }, label),
            ),
          ),
        ),
        h('div.st3-section',
          h('div.st3-section-label', '3D Material Finish'),
          h('div.stp-presets',
            ...PAINT3D_FINISHES.map((f) =>
              h('button.st3-pill' + (st.finish === f.id ? '.active' : ''), {
                type: 'button',
                onclick: () => {
                  st.finish = f.id;
                  if (scene3d.getSelected()) scene3d.updateSelectedMaterial({ finish: f.id });
                  renderRight();
                },
              }, f.label),
            ),
          ),
        ),
        sel
          ? h('div.st3-section',
              h('div.st3-section-label', `Selected: ${sel.name}`),
              sliderRow('Rotate X (°)', Math.round((sel.group.rotation.x * 180) / Math.PI), -180, 180, 1, (v) => {
                sel.group.rotation.x = (v * Math.PI) / 180;
                scene3d.render();
              }),
              sliderRow('Rotate Y (°)', Math.round((sel.group.rotation.y * 180) / Math.PI), -180, 180, 1, (v) => {
                sel.group.rotation.y = (v * Math.PI) / 180;
                scene3d.render();
              }),
              sliderRow('Rotate Z (°)', Math.round((sel.group.rotation.z * 180) / Math.PI), -180, 180, 1, (v) => {
                sel.group.rotation.z = (v * Math.PI) / 180;
                scene3d.render();
              }),
              sliderRow('Scale', Number(sel.group.scale.x.toFixed(2)), 0.25, 3, 0.05, (v) => {
                sel.group.scale.setScalar(v);
                scene3d.render();
              }),
              sliderRow('Depth (Z)', Number(sel.group.position.z.toFixed(2)), -2, 3, 0.1, (v) => {
                sel.group.position.z = v;
                scene3d.render();
              }),
              h('div.st3-grid2',
                h('button.btn.small', { type: 'button', onclick: () => { scene3d.duplicateSelected(); renderLeft(); renderRight(); } }, 'Duplicate'),
                h('button.btn.small.danger', { type: 'button', onclick: () => { scene3d.deleteSelected(); renderLeft(); renderRight(); renderTopBar(); } }, 'Delete'),
              ),
            )
          : null,
      );
      return;
    }

    // ---------- 5. STICKERS & TEXTURES TAB ----------
    if (st.tab === 'stickers') {
      const allStickers = [...st.customStickers, ...PAINT3D_STICKERS];
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Stickers & Emojis (Click canvas or 3D object)'),
          h('div.p3d-sticker-grid',
            ...allStickers.map((s) =>
              h('button.p3d-sticker-btn' + (st.stickerId === s.id ? '.active' : ''), {
                type: 'button',
                title: s.label,
                onclick: () => { st.stickerId = s.id; renderRight(); },
              }, s.url ? h('img', { src: s.url, alt: s.label, style: { width: '24px', height: '24px', objectFit: 'contain' } }) : s.emoji),
            ),
          ),
          sliderRow('Sticker Size (px)', st.stickerSize, 32, 420, 4, (v) => { st.stickerSize = v; }),
          h('button.btn.small', { type: 'button', onclick: () => stickerFileInput.click() }, '+ Add Custom Sticker'),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Procedural Textures'),
          h('div.stp-presets',
            ...PAINT3D_TEXTURES.map((tx) =>
              h('button.st3-pill' + (st.textureId === tx.id ? '.active' : ''), {
                type: 'button',
                onclick: () => {
                  st.textureId = tx.id;
                  if (scene3d.getSelected()) {
                    scene3d.updateSelectedMaterial({ texture: tx.id, color: st.color });
                  }
                  renderRight();
                },
              }, tx.label),
            ),
          ),
        ),
      );
      return;
    }

    // ---------- 6. TEXT TAB ----------
    if (st.tab === 'text') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Text Mode'),
          h('div.st3-grid2',
            h('button.btn.small' + (st.textMode === '2d' ? '.primary' : ''), { type: 'button', onclick: () => { st.textMode = '2d'; renderRight(); } }, '2D Text'),
            h('button.btn.small' + (st.textMode === '3d' ? '.primary' : ''), { type: 'button', onclick: () => { st.textMode = '3d'; renderRight(); } }, '3D Text'),
          ),
          h('label.st3-field', h('span', 'Text'), h('input.st3-input', {
            type: 'text',
            value: st.textValue,
            oninput: (e) => { st.textValue = e.target.value; },
          })),
          h('label.st3-field', h('span', 'Font'), h('select.st3-select', {
            onchange: (e) => { st.textFont = e.target.value; },
          }, ...[
            ['system-ui, sans-serif', 'Sans Serif'],
            ['Georgia, serif', 'Serif'],
            ['Impact, Haettenschweiler, sans-serif', 'Impact'],
            ['"Courier New", monospace', 'Monospace'],
            ['"Comic Sans MS", cursive', 'Comic'],
          ].map(([val, lbl]) => h('option', { value: val, selected: st.textFont === val }, lbl)))),
          sliderRow('Font Size', st.textSize, 16, 160, 2, (v) => { st.textSize = v; }),
          h('div.stp-presets',
            h('button.st3-pill' + (st.textBold ? '.active' : ''), { type: 'button', onclick: () => { st.textBold = !st.textBold; renderRight(); } }, 'Bold'),
            h('button.st3-pill' + (st.textItalic ? '.active' : ''), { type: 'button', onclick: () => { st.textItalic = !st.textItalic; renderRight(); } }, 'Italic'),
            h('button.st3-pill' + (st.textUnderline ? '.active' : ''), { type: 'button', onclick: () => { st.textUnderline = !st.textUnderline; renderRight(); } }, 'Underline'),
            h('button.st3-pill' + (st.textBg ? '.active' : ''), { type: 'button', onclick: () => { st.textBg = !st.textBg; renderRight(); } }, 'Pill BG'),
          ),
          st.textMode === '3d'
            ? h('button.btn.primary', {
                type: 'button',
                onclick: () => {
                  const rec = scene3d.add3DText(st.textValue, st.color, st.finish);
                  st.tab = 'shapes3d';
                  renderAll();
                  toast(`Added 3D Text "${rec.name}"`);
                },
              }, 'Add Extruded 3D Text')
            : h('p.muted.small', 'Click anywhere on the canvas to place 2D text.'),
        ),
      );
      return;
    }

    // ---------- 7. EFFECTS & FILTERS TAB ----------
    if (st.tab === 'effects') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', '360° Lighting Wheel'),
          renderLightingWheel(),
          sliderRow('Light Elevation (°)', st.lightElevation, 5, 85, 1, (v) => {
            st.lightElevation = v;
            scene3d.setLightWheel(st.lightAngle, st.lightElevation);
          }),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Filters & Moods'),
          sliderRow('Filter Intensity (%)', st.adj.effectIntensity, 0, 100, 1, (v) => {
            st.adj.effectIntensity = v;
            renderStage();
          }),
          h('div.stp-presets',
            ...PAINT3D_EFFECTS.map((fx) =>
              h('button.st3-pill' + (st.adj.effect === fx.id ? '.active' : ''), {
                type: 'button',
                onclick: () => {
                  st.adj.effect = fx.id;
                  scene3d.setLightingPreset(fx);
                  renderStage();
                  renderRight();
                },
              }, fx.label),
            ),
          ),
        ),
      );
      return;
    }

    // ---------- 8. CANVAS, RESIZE & SKEW, BACKGROUND REMOVAL TAB ----------
    if (st.tab === 'canvas') {
      const isPct = st.resizeUnit === 'pct';
      const wInp = h('input.st3-num', { type: 'number', value: isPct ? '100' : String(st.canvasW), min: isPct ? '10' : '24', max: isPct ? '400' : '4096' });
      const hInp = h('input.st3-num', { type: 'number', value: isPct ? '100' : String(st.canvasH), min: isPct ? '10' : '24', max: isPct ? '400' : '4096' });
      wInp.oninput = () => {
        if (!st.lockAspect) return;
        const val = Number(wInp.value);
        if (!val) return;
        hInp.value = isPct ? String(val) : String(Math.max(24, Math.round((val / st.canvasW) * st.canvasH)));
      };
      hInp.oninput = () => {
        if (!st.lockAspect) return;
        const val = Number(hInp.value);
        if (!val) return;
        wInp.value = isPct ? String(val) : String(Math.max(24, Math.round((val / st.canvasH) * st.canvasW)));
      };

      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Background Tools (1-Click)'),
          h('div.st3-grid2',
            h('button.btn.small.primary', {
              type: 'button',
              onclick: () => {
                st.transparentCanvas = true;
                applyBackgroundAction(activeCtx(), 'remove', { sensitivity: st.bgSensitivity });
                pushHistory();
                renderAll();
                toast('Removed background (transparent PNG)');
              },
            }, 'Remove BG'),
            h('button.btn.small', {
              type: 'button',
              onclick: () => {
                applyBackgroundAction(activeCtx(), 'blur', { sensitivity: st.bgSensitivity, blurPx: st.bgBlur });
                pushHistory();
                renderAll();
                toast('Blurred background');
              },
            }, 'Blur BG'),
          ),
          h('div.p3d-color-pair',
            h('input', {
              type: 'color',
              value: st.bgReplaceColor,
              oninput: (e) => { st.bgReplaceColor = e.target.value; },
            }),
            h('button.btn.small', {
              type: 'button',
              style: { flex: '1' },
              onclick: () => {
                applyBackgroundAction(activeCtx(), 'replace', { sensitivity: st.bgSensitivity, replaceColor: st.bgReplaceColor });
                pushHistory();
                renderAll();
                toast('Replaced background color');
              },
            }, 'Replace BG Color'),
          ),
          sliderRow('BG Edge Sensitivity', st.bgSensitivity, 12, 95, 1, (v) => { st.bgSensitivity = v; }),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Resize & Skew'),
          h('div.st3-grid2',
            h('button.btn.small' + (st.resizeUnit === 'px' ? '.primary' : ''), { type: 'button', onclick: () => { st.resizeUnit = 'px'; renderRight(); } }, 'Pixels (px)'),
            h('button.btn.small' + (st.resizeUnit === 'pct' ? '.primary' : ''), { type: 'button', onclick: () => { st.resizeUnit = 'pct'; renderRight(); } }, 'Percent (%)'),
          ),
          h('div.st3-grid2', { style: { marginTop: '6px' } },
            h('label.st3-field', h('span', isPct ? 'Width (%)' : 'Width (px)'), wInp),
            h('label.st3-field', h('span', isPct ? 'Height (%)' : 'Height (px)'), hInp),
          ),
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: st.lockAspect, onchange: (e) => { st.lockAspect = e.target.checked; } }),
            'Maintain aspect ratio',
          ),
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: st.resizeImageWithCanvas, onchange: (e) => { st.resizeImageWithCanvas = e.target.checked; } }),
            'Scale image with canvas',
          ),
          h('button.btn.small.primary', {
            type: 'button',
            onclick: () => {
              const nw = isPct ? Math.round((st.canvasW * (Number(wInp.value) || 100)) / 100) : (Number(wInp.value) || st.canvasW);
              const nh = isPct ? Math.round((st.canvasH * (Number(hInp.value) || 100)) / 100) : (Number(hInp.value) || st.canvasH);
              resizeCanvasUser(nw, nh);
            },
          }, 'Apply Resize'),
          sliderRow('Skew Horizontal (°)', st.skewX, -60, 60, 1, (v) => { st.skewX = v; }),
          sliderRow('Skew Vertical (°)', st.skewY, -60, 60, 1, (v) => { st.skewY = v; }),
          h('button.btn.small', {
            type: 'button',
            onclick: () => {
              if (!st.skewX && !st.skewY) return;
              applySkewToCanvas(activeCtx(), st.skewX, st.skewY, st.transparentCanvas || st.layers.length > 1);
              st.skewX = 0;
              st.skewY = 0;
              pushHistory();
              renderAll();
              toast('Applied skew');
            },
          }, 'Apply Skew'),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Canvas Backdrop'),
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: st.showCanvas, onchange: (e) => { st.showCanvas = e.target.checked; renderStage(); } }),
            'Show 2D canvas',
          ),
          h('label.st3-check',
            h('input', {
              type: 'checkbox',
              checked: st.transparentCanvas,
              onchange: (e) => { st.transparentCanvas = e.target.checked; compositeLayersToPaint(); renderStage(); },
            }),
            'Transparent canvas',
          ),
        ),
      );
      return;
    }

    // ---------- 9. ADJUST & EXPORT TAB (Windows Photos Parity) ----------
    fill(rightPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Quick Enhance'),
        h('div.st3-grid2',
          h('button.btn.small.primary', {
            type: 'button',
            onclick: () => {
              if (autoEnhanceCanvas(activeCtx())) {
                pushHistory();
                toast('Applied Auto Enhance');
              }
            },
          }, '✨ Auto Enhance'),
          h('button.btn.small', {
            type: 'button',
            onclick: () => { st.adj = defaultAdjustments(); renderStage(); renderRight(); toast('Adjustments reset'); },
          }, 'Reset All'),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Light, Color & Clarity'),
        sliderRow('Exposure (EV)', st.adj.exposure, -2, 2, 0.1, (v) => { st.adj.exposure = v; renderStage(); }),
        sliderRow('Brightness', st.adj.brightness, -100, 100, 1, (v) => { st.adj.brightness = v; renderStage(); }),
        sliderRow('Contrast', st.adj.contrast, -100, 100, 1, (v) => { st.adj.contrast = v; renderStage(); }),
        sliderRow('Highlights', st.adj.highlights, -100, 100, 1, (v) => { st.adj.highlights = v; renderStage(); }),
        sliderRow('Shadows', st.adj.shadows, -100, 100, 1, (v) => { st.adj.shadows = v; renderStage(); }),
        sliderRow('Saturation', st.adj.saturation, -100, 100, 1, (v) => { st.adj.saturation = v; renderStage(); }),
        sliderRow('Temperature', st.adj.temperature, -100, 100, 1, (v) => { st.adj.temperature = v; renderStage(); }),
        sliderRow('Tint', st.adj.tint, -100, 100, 1, (v) => { st.adj.tint = v; renderStage(); }),
        sliderRow('Sharpness', st.adj.sharpness, 0, 100, 1, (v) => { st.adj.sharpness = v; renderStage(); }),
        sliderRow('Blur', st.adj.blur, 0, 20, 0.5, (v) => { st.adj.blur = v; renderStage(); }),
        sliderRow('Vignette', st.adj.vignette, 0, 100, 5, (v) => { st.adj.vignette = v; renderStage(); }),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Export Settings'),
        h('label.st3-field', h('span', 'Format'), h('select.st3-select', {
          onchange: (e) => { st.format = e.target.value; renderTopBar(); },
        }, ...['png', 'jpeg', 'webp'].map((f) => h('option', { value: f, selected: st.format === f }, f.toUpperCase())))),
        sliderRow('Quality (%)', st.quality, 40, 100, 1, (v) => { st.quality = v; }),
      ),
    );
  }

  function renderAll() {
    renderTopBar();
    renderLeft();
    renderStage();
    renderHud();
    renderRight();
  }

  // Initialize blank layer stack or load library photo
  initFreshLayerStack(true);
  captureOriginalSnap();
  pushHistory();

  if (Number.isInteger(photoIdParam) && photoIdParam > 0) {
    try {
      const p = await api(`/api/studio/photo/library/${photoIdParam}`);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => drawImageToCanvas(img, p.name, { kind: 'library', photoId: p.id, name: p.name, url: p.full }, false);
      img.src = p.full;
    } catch (err) {
      toast(err.message || 'Could not load photo', 'error');
    }
  }

  renderAll();
  return {
    el: root,
    cleanup() {
      st.replaying = false;
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('paste', pasteFromClipboardEvent);
      cols.cleanup?.();
      scene3d.dispose();
    },
  };
}
