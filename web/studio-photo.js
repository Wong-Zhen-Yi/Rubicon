// Rubicon Photo Studio — Complete Paint 3D + Non-Destructive Photo Editor.
// Includes every Paint 3D capability:
//   - Brushes (10 Paint 3D brushes + Fill Bucket + Eyedropper + 4 material finishes)
//   - 2D Shapes (20 interactive shapes with stroke/fill/opacity)
//   - 3D Shapes (9 primitives, 3D Doodle [Tube / Soft Edge / Sharp Edge], 5 starter 3D Models, 3D View orbit, GLB export)
//   - Stickers & Procedural Textures (18 stickers + custom image stickers + 10 textures, stamp 2D or wrap onto 3D)
//   - Text (2D Text & extruded 3D Text)
//   - Effects (360° interactive Lighting Wheel + 16 Paint 3D mood filters + full photo color grading)
//   - Canvas (Show/hide, Transparent canvas, Resize, Crop, Select/Lasso, Magic Select cutout + autofill, History Replay)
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

const TOOL_TABS = [
  { id: 'brushes', label: 'Brushes', icon: 'edit' },
  { id: 'shapes2d', label: '2D shapes', icon: 'grid' },
  { id: 'shapes3d', label: '3D shapes', icon: 'cube' },
  { id: 'stickers', label: 'Stickers', icon: 'spark' },
  { id: 'text', label: 'Text', icon: 'cc' },
  { id: 'effects', label: 'Effects', icon: 'palette' },
  { id: 'canvas', label: 'Canvas', icon: 'image' },
  { id: 'photo', label: 'Photo', icon: 'gear' },
];

const CROP_RATIOS = [
  ['none', 'Free / None'],
  ['1:1', '1:1 Square'],
  ['4:3', '4:3'],
  ['3:2', '3:2'],
  ['16:9', '16:9'],
  ['9:16', '9:16'],
];

function defaultAdjustments() {
  return {
    exposure: 0,
    brightness: 0,
    contrast: 0,
    saturation: 0,
    temperature: 0,
    blur: 0,
    vignette: 0,
    effect: 'none',
    flipX: false,
    flipY: false,
    rotate: 0,
    straighten: 0,
  };
}

function buildCssFilter(adj) {
  const parts = [];
  const bright = Math.max(0.1, 1 + adj.brightness / 100 + adj.exposure * 0.35);
  const contrast = Math.max(0.1, 1 + adj.contrast / 100);
  const sat = Math.max(0, 1 + adj.saturation / 100);
  if (Math.abs(bright - 1) > 0.005) parts.push(`brightness(${bright.toFixed(3)})`);
  if (Math.abs(contrast - 1) > 0.005) parts.push(`contrast(${contrast.toFixed(3)})`);
  if (Math.abs(sat - 1) > 0.005) parts.push(`saturate(${sat.toFixed(3)})`);
  if (adj.temperature > 0) parts.push(`sepia(${(adj.temperature / 250).toFixed(3)})`);
  if (adj.temperature < 0) parts.push(`hue-rotate(${(adj.temperature * 0.18).toFixed(1)}deg)`);
  if (adj.blur > 0) parts.push(`blur(${(adj.blur * 0.5).toFixed(1)}px)`);
  const fx = PAINT3D_EFFECTS.find((e) => e.id === adj.effect);
  if (fx && fx.filter !== 'none') parts.push(fx.filter);
  return parts.length ? parts.join(' ') : 'none';
}

export async function photoStudioView(ctx) {
  const photoIdParam = Number(ctx?.query?.get('photoId') || 0);

  const st = {
    source: null, // null (blank Paint 3D canvas) | { kind: 'library'|'upload', photoId?, uploadId?, name, url }
    tab: 'brushes',
    // Brush & color state
    brushId: 'marker',
    brushSize: 14,
    opacity: 100,
    color: '#f2b544',
    strokeColor: '#ffffff',
    finish: 'matte',
    eyedropper: false,
    // 2D shape state
    shape2d: 'star5',
    shapeFilled: true,
    shapeStroked: true,
    shapeStrokeWidth: 4,
    // 3D state
    doodleMode: null, // null | 'tube' | 'softDoodle' | 'sharpDoodle'
    is3DView: false,
    // Stickers & Textures
    stickerId: 'star',
    customStickers: [], // { id, label, image }
    stickerSize: 120,
    textureId: 'none',
    // Text
    textMode: '2d', // '2d' | '3d'
    textValue: 'Paint 3D',
    textFont: 'system-ui, sans-serif',
    textSize: 56,
    textBold: true,
    textItalic: false,
    textUnderline: false,
    textBg: false,
    // Canvas / Selection / Magic Select
    canvasW: 1280,
    canvasH: 720,
    showCanvas: true,
    transparentCanvas: false,
    lockAspect: true,
    resizeImageWithCanvas: true,
    selectMode: null, // null | 'rect' | 'magic'
    selectionBox: null, // { x, y, w, h }
    magicStep: 'box', // 'box' | 'refine'
    magicBrush: 'add', // 'add' | 'remove'
    magicAutofill: true,
    magicStrokes: [],
    clipboardCutout: null,
    // Photo adjustments & export
    adj: defaultAdjustments(),
    lightAngle: 45,
    lightElevation: 42,
    format: 'png',
    quality: 92,
    exporting: false,
    // History (Paint 3D History Replay!)
    history: [], // ImageData snapshots
    historyIdx: -1,
    replaying: false,
  };

  // Canvases: paintCanvas (2D), overlayCanvas (drag preview / selection / magic select), webglCanvas (3D)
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

  const fileInput = h('input', {
    type: 'file',
    accept: 'image/*',
    hidden: true,
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) await loadLocalImageFile(f);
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
  const stage = h('div.stp-stage.p3d-stage');
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioPhoto',
    className: 'stp-body',
    left: { title: 'Tools & Palette', iconName: 'palette', className: 'stp-left' },
    center: stage,
    right: { title: 'Paint 3D Options', iconName: 'gear', className: 'stp-controls' },
  });
  const leftPanel = cols.left.body;
  const rightPanel = cols.right.body;
  const root = h('section.studio-page.stp-root.p3d-root', fileInput, stickerFileInput, topBar, cols.el);

  // ---------- History Management (Undo / Redo / History Replay) ----------

  function clearCanvasToDefault() {
    paintCtx.clearRect(0, 0, st.canvasW, st.canvasH);
    if (!st.transparentCanvas) {
      paintCtx.fillStyle = '#ffffff';
      paintCtx.fillRect(0, 0, st.canvasW, st.canvasH);
    }
    scene3d.syncCanvasTexture();
  }

  function pushHistory() {
    const snap = paintCtx.getImageData(0, 0, st.canvasW, st.canvasH);
    st.history = st.history.slice(0, st.historyIdx + 1);
    st.history.push(snap);
    if (st.history.length > 45) st.history.shift();
    st.historyIdx = st.history.length - 1;
    scene3d.syncCanvasTexture();
    renderTopBar();
  }

  function restoreHistoryAt(idx) {
    if (idx < 0 || idx >= st.history.length) return;
    st.historyIdx = idx;
    const snap = st.history[idx];
    if (snap.width !== st.canvasW || snap.height !== st.canvasH) {
      resizeCanvasesRaw(snap.width, snap.height);
    }
    paintCtx.putImageData(snap, 0, 0);
    scene3d.syncCanvasTexture();
    renderTopBar();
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
    st.canvasW = Math.max(64, Math.min(4096, Math.round(w)));
    st.canvasH = Math.max(64, Math.min(4096, Math.round(h)));
    paintCanvas.width = st.canvasW;
    paintCanvas.height = st.canvasH;
    overlayCanvas.width = st.canvasW;
    overlayCanvas.height = st.canvasH;
    scene3d.resize(st.canvasW, st.canvasH);
  }

  function resizeCanvasUser(newW, newH) {
    const tmp = document.createElement('canvas');
    tmp.width = st.canvasW;
    tmp.height = st.canvasH;
    tmp.getContext('2d').drawImage(paintCanvas, 0, 0);
    resizeCanvasesRaw(newW, newH);
    clearCanvasToDefault();
    if (st.resizeImageWithCanvas) {
      paintCtx.drawImage(tmp, 0, 0, st.canvasW, st.canvasH);
    } else {
      paintCtx.drawImage(tmp, 0, 0);
    }
    pushHistory();
    renderAll();
  }

  function drawImageToCanvas(img, name, meta) {
    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const w = Math.max(64, Math.round((img.naturalWidth || img.width) * scale));
    const h = Math.max(64, Math.round((img.naturalHeight || img.height) * scale));
    resizeCanvasesRaw(w, h);
    paintCtx.clearRect(0, 0, w, h);
    paintCtx.drawImage(img, 0, 0, w, h);
    st.source = meta;
    st.adj = defaultAdjustments();
    st.history = [];
    st.historyIdx = -1;
    pushHistory();
    renderAll();
    toast(`Opened "${name}" (${w}×${h})`);
  }

  async function loadLocalImageFile(file) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      drawImageToCanvas(img, file.name, { kind: 'upload', name: file.name, url });
    };
    img.onerror = () => toast('Could not decode image file', 'error');
    img.src = url;
  }

  // ---------- Flatten & Export (PNG/JPEG/WebP + Save Beside Original + GLB) ----------

  function buildFlattenedCanvas() {
    const out = document.createElement('canvas');
    out.width = st.canvasW;
    out.height = st.canvasH;
    const octx = out.getContext('2d');
    if (!st.transparentCanvas || st.format === 'jpeg') {
      octx.fillStyle = '#ffffff';
      octx.fillRect(0, 0, st.canvasW, st.canvasH);
    }
    octx.save();
    octx.filter = buildCssFilter(st.adj);
    octx.translate(st.canvasW / 2, st.canvasH / 2);
    if (st.adj.flipX) octx.scale(-1, 1);
    if (st.adj.flipY) octx.scale(1, -1);
    const deg = (st.adj.rotate || 0) + (st.adj.straighten || 0);
    if (deg) octx.rotate((deg * Math.PI) / 180);
    if (st.showCanvas) {
      octx.drawImage(paintCanvas, -st.canvasW / 2, -st.canvasH / 2);
    }
    octx.restore();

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
      const base = (st.source?.name || 'paint3d').replace(/\.[^.]+$/, '');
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
      a.download = `paint3d-scene-${Date.now().toString(36)}.glb`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Exported 3D scene (.GLB)');
    } catch (err) {
      toast(err.message || 'GLB export failed', 'error');
    }
  }

  // ---------- Stage Pointer Interaction (Brushes, Shapes, 3D Doodles, Stickers, Text, Selection, Magic Select, 3D Orbit) ----------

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
    if (st.selectionBox) {
      const b = st.selectionBox;
      overlayCtx.save();
      overlayCtx.strokeStyle = st.selectMode === 'magic' ? '#7de2bc' : '#f2b544';
      overlayCtx.lineWidth = 2.5;
      overlayCtx.setLineDash([8, 6]);
      overlayCtx.strokeRect(b.x, b.y, b.w, b.h);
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
  }

  function activeStickerObj() {
    return st.customStickers.find((s) => s.id === st.stickerId)
      || PAINT3D_STICKERS.find((s) => s.id === st.stickerId)
      || PAINT3D_STICKERS[0];
  }

  let drag = null;

  overlayCanvas.addEventListener('pointerdown', (e) => {
    const pt = canvasCoords(e);
    overlayCanvas.setPointerCapture(e.pointerId);

    // 3D View Orbit
    if (st.is3DView) {
      const picked = scene3d.pickAtClientPoint(e.clientX, e.clientY);
      if (picked && e.shiftKey) {
        drag = { kind: 'move3d', lastX: e.clientX, lastY: e.clientY };
      } else {
        drag = { kind: 'orbit3d', lastX: e.clientX, lastY: e.clientY };
      }
      renderRight();
      return;
    }

    // Eyedropper
    if (st.eyedropper) {
      const px = paintCtx.getImageData(Math.floor(pt.x), Math.floor(pt.y), 1, 1).data;
      st.color = `#${[px[0], px[1], px[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      st.eyedropper = false;
      renderLeft();
      renderRight();
      toast(`Picked color ${st.color}`);
      return;
    }

    // Magic Select
    if (st.selectMode === 'magic') {
      if (st.magicStep === 'box') {
        drag = { kind: 'magicBox', start: pt };
      } else {
        const stroke = { mode: st.magicBrush, radius: 14, points: [pt] };
        st.magicStrokes.push(stroke);
        drag = { kind: 'magicStroke', stroke };
        redrawOverlay();
      }
      return;
    }

    // Rectangular Selection
    if (st.selectMode === 'rect') {
      drag = { kind: 'selectBox', start: pt };
      return;
    }

    // 3D Doodle or 3D object pick/drag
    if (st.tab === 'shapes3d') {
      if (st.doodleMode) {
        drag = { kind: 'doodle3d', mode: st.doodleMode, points: [pt] };
        return;
      }
      const picked = scene3d.pickAtClientPoint(e.clientX, e.clientY);
      if (picked) {
        drag = { kind: 'move3d', lastX: e.clientX, lastY: e.clientY };
        renderRight();
        return;
      }
    }

    // Stickers tab: stamp onto 3D object if clicked, else stamp onto 2D canvas
    if (st.tab === 'stickers') {
      const picked = scene3d.pickAtClientPoint(e.clientX, e.clientY);
      const stk = createStickerCanvas(activeStickerObj());
      if (picked) {
        scene3d.updateSelectedMaterial({ stickerCanvas: stk });
        toast(`Applied sticker onto ${picked.name}`);
        return;
      }
      const sz = st.stickerSize;
      paintCtx.drawImage(stk, pt.x - sz / 2, pt.y - sz / 2, sz, sz);
      pushHistory();
      return;
    }

    // Text tab: stamp 2D text at click location (3D text is added via button)
    if (st.tab === 'text' && st.textMode === '2d') {
      const txt = st.textValue.trim();
      if (!txt) return;
      paintCtx.save();
      const weight = st.textBold ? 'bold ' : '';
      const italic = st.textItalic ? 'italic ' : '';
      paintCtx.font = `${italic}${weight}${st.textSize}px ${st.textFont}`;
      paintCtx.textBaseline = 'middle';
      paintCtx.textAlign = 'center';
      if (st.textBg) {
        const metrics = paintCtx.measureText(txt);
        const pad = 14;
        paintCtx.fillStyle = 'rgba(20,24,35,0.78)';
        paintCtx.fillRect(pt.x - metrics.width / 2 - pad, pt.y - st.textSize * 0.65, metrics.width + pad * 2, st.textSize * 1.3);
      }
      paintCtx.fillStyle = st.color;
      paintCtx.fillText(txt, pt.x, pt.y);
      if (st.textUnderline) {
        const w = paintCtx.measureText(txt).width;
        paintCtx.strokeStyle = st.color;
        paintCtx.lineWidth = Math.max(2, st.textSize * 0.06);
        paintCtx.beginPath();
        paintCtx.moveTo(pt.x - w / 2, pt.y + st.textSize * 0.45);
        paintCtx.lineTo(pt.x + w / 2, pt.y + st.textSize * 0.45);
        paintCtx.stroke();
      }
      paintCtx.restore();
      pushHistory();
      return;
    }

    // 2D Shapes
    if (st.tab === 'shapes2d') {
      drag = { kind: 'shape2d', start: pt, cur: pt };
      return;
    }

    // Brushes (default)
    if (st.brushId === 'fill') {
      if (st.textureId !== 'none') {
        const pat = paintCtx.createPattern(createProceduralTextureCanvas(st.textureId, st.color), 'repeat');
        if (pat) {
          paintCtx.fillStyle = pat;
          paintCtx.fillRect(0, 0, st.canvasW, st.canvasH);
          pushHistory();
        }
        return;
      }
      if (floodFillCanvas(paintCtx, pt.x, pt.y, st.color, 32)) {
        pushHistory();
      }
      return;
    }
    drag = { kind: 'brush', last: pt };
    paintBrushSegment(paintCtx, st.brushId, pt, pt, {
      size: st.brushSize,
      opacity: st.opacity,
      color: st.color,
      transparentCanvas: st.transparentCanvas,
    });
  });

  overlayCanvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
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
    const pt = canvasCoords(e);
    if (drag.kind === 'brush') {
      paintBrushSegment(paintCtx, st.brushId, drag.last, pt, {
        size: st.brushSize,
        opacity: st.opacity,
        color: st.color,
        transparentCanvas: st.transparentCanvas,
      });
      drag.last = pt;
      return;
    }
    if (drag.kind === 'shape2d') {
      drag.cur = pt;
      clearOverlay();
      draw2DShape(overlayCtx, st.shape2d, drag.start.x, drag.start.y, pt.x, pt.y, {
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
      if (Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 6) {
        drag.points.push(pt);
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
    if (drag.kind === 'selectBox' || drag.kind === 'magicBox') {
      st.selectionBox = {
        x: Math.min(drag.start.x, pt.x),
        y: Math.min(drag.start.y, pt.y),
        w: Math.max(8, Math.abs(pt.x - drag.start.x)),
        h: Math.max(8, Math.abs(pt.y - drag.start.y)),
      };
      redrawOverlay();
      return;
    }
    if (drag.kind === 'magicStroke') {
      drag.stroke.points.push(pt);
      redrawOverlay();
    }
  });

  const finishDrag = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'brush') {
      pushHistory();
    } else if (d.kind === 'shape2d') {
      clearOverlay();
      draw2DShape(paintCtx, st.shape2d, d.start.x, d.start.y, d.cur.x, d.cur.y, {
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
    } else if (d.kind === 'selectBox' || d.kind === 'magicBox') {
      renderRight();
    }
  };
  overlayCanvas.addEventListener('pointerup', finishDrag);
  overlayCanvas.addEventListener('pointercancel', finishDrag);
  overlayCanvas.addEventListener('wheel', (e) => {
    if (st.is3DView) {
      e.preventDefault();
      scene3d.zoomBy(e.deltaY);
    }
  }, { passive: false });

  // ---------- Selection & Magic Select Actions ----------

  function extractSelectionCanvas() {
    if (!st.selectionBox) return null;
    const b = st.selectionBox;
    const c = document.createElement('canvas');
    c.width = Math.max(2, Math.round(b.w));
    c.height = Math.max(2, Math.round(b.h));
    c.getContext('2d').drawImage(paintCanvas, b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
    return c;
  }

  function applyCropToSelection() {
    const c = extractSelectionCanvas();
    if (!c) return;
    resizeCanvasesRaw(c.width, c.height);
    paintCtx.clearRect(0, 0, c.width, c.height);
    paintCtx.drawImage(c, 0, 0);
    st.selectionBox = null;
    st.selectMode = null;
    clearOverlay();
    pushHistory();
    renderAll();
    toast(`Cropped to ${c.width}×${c.height}`);
  }

  function applyAspectCrop(ratio) {
    if (ratio === 'none') return;
    const [rw, rh] = ratio.split(':').map(Number);
    if (!rw || !rh) return;
    const target = rw / rh;
    const cur = st.canvasW / st.canvasH;
    let x = 0, y = 0, w = st.canvasW, h = st.canvasH;
    if (cur > target) {
      w = Math.round(st.canvasH * target);
      x = Math.round((st.canvasW - w) / 2);
    } else {
      h = Math.round(st.canvasW / target);
      y = Math.round((st.canvasH - h) / 2);
    }
    st.selectionBox = { x, y, w, h };
    applyCropToSelection();
  }

  function finishMagicSelect() {
    if (!st.selectionBox) return toast('Drag a box around the subject first', 'error');
    const { cutout } = runMagicSelect(paintCanvas, st.selectionBox, st.magicStrokes, st.magicAutofill);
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

  // ---------- Renderers ----------

  function renderTopBar() {
    fill(topBar,
      h('div.st3-group',
        h('span.st3-title', icon('palette'), 'Photo Studio · Paint 3D'),
        h('div.p3d-tabbar',
          ...TOOL_TABS.map((t) =>
            h('button.st3-pill' + (st.tab === t.id ? '.active' : ''), {
              type: 'button',
              onclick: () => {
                st.tab = t.id;
                st.selectMode = null;
                st.doodleMode = null;
                clearOverlay();
                renderTopBar();
                renderLeft();
                renderRight();
              },
            }, icon(t.icon), t.label),
          ),
        ),
      ),
      h('div.st3-group',
        h('button.btn.small' + (st.is3DView ? '.primary' : ''), {
          type: 'button',
          title: 'Orbit the canvas in 3D space',
          onclick: () => {
            st.is3DView = !st.is3DView;
            scene3d.set3DView(st.is3DView);
            renderTopBar();
            renderStage();
          },
        }, icon('cube'), st.is3DView ? '3D View: On' : '3D View'),
        h('button.btn.small', { type: 'button', disabled: st.historyIdx <= 0, onclick: undo }, 'Undo'),
        h('button.btn.small', { type: 'button', disabled: st.historyIdx >= st.history.length - 1, onclick: redo }, 'Redo'),
        h('button.btn.small', { type: 'button', disabled: st.history.length < 2 || st.replaying, onclick: replayHistory }, 'History'),
        h('button.btn.small', { type: 'button', onclick: () => fileInput.click() }, 'Open Photo'),
        st.source?.kind === 'library'
          ? h('button.btn.small', { type: 'button', disabled: st.exporting, onclick: () => exportImage({ saveBesideOriginal: true }) }, 'Save Copy')
          : null,
        scene3d.items.length
          ? h('button.btn.small', { type: 'button', onclick: exportGlb }, 'Export .GLB')
          : null,
        h('button.btn.small.primary', { type: 'button', disabled: st.exporting, onclick: () => exportImage() },
          st.exporting ? 'Exporting…' : `Export ${st.format.toUpperCase()}`,
        ),
      ),
    );
  }

  function renderLeft() {
    fill(leftPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Quick Tools'),
        h('div.st3-grid2',
          h('button.btn.small' + (st.selectMode === 'rect' ? '.primary' : ''), {
            type: 'button',
            onclick: () => {
              st.selectMode = st.selectMode === 'rect' ? null : 'rect';
              st.selectionBox = null;
              clearOverlay();
              renderLeft();
              renderRight();
            },
          }, 'Select'),
          h('button.btn.small' + (st.selectMode === 'magic' ? '.primary' : ''), {
            type: 'button',
            onclick: () => {
              st.selectMode = st.selectMode === 'magic' ? null : 'magic';
              st.magicStep = 'box';
              st.magicStrokes = [];
              st.selectionBox = null;
              clearOverlay();
              renderLeft();
              renderRight();
            },
          }, 'Magic Select'),
          h('button.btn.small' + (st.eyedropper ? '.primary' : ''), {
            type: 'button',
            onclick: () => { st.eyedropper = !st.eyedropper; renderLeft(); },
          }, 'Eyedropper'),
          h('button.btn.small', {
            type: 'button',
            onclick: () => { clearCanvasToDefault(); pushHistory(); toast('Canvas cleared'); },
          }, 'Clear 2D'),
        ),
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
        h('div.st3-grid2', { style: { marginTop: '8px' } },
          h('label.st3-field', h('span', 'Primary'), h('input', {
            type: 'color',
            value: st.color,
            oninput: (e) => {
              st.color = e.target.value;
              if (st.tab === 'shapes3d' && scene3d.getSelected()) scene3d.updateSelectedMaterial({ color: st.color });
              renderLeft();
            },
          })),
          h('label.st3-field', h('span', 'Outline'), h('input', {
            type: 'color',
            value: st.strokeColor,
            oninput: (e) => { st.strokeColor = e.target.value; },
          })),
        ),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Material Finish'),
        h('div.stp-presets',
          ...PAINT3D_FINISHES.map((f) =>
            h('button.st3-pill' + (st.finish === f.id ? '.active' : ''), {
              type: 'button',
              onclick: () => {
                st.finish = f.id;
                if (scene3d.getSelected()) scene3d.updateSelectedMaterial({ finish: f.id });
                renderLeft();
              },
            }, f.label),
          ),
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
    const filter = buildCssFilter(st.adj);
    const transforms = [];
    if (st.adj.flipX) transforms.push('scaleX(-1)');
    if (st.adj.flipY) transforms.push('scaleY(-1)');
    const deg = (st.adj.rotate || 0) + (st.adj.straighten || 0);
    if (deg) transforms.push(`rotate(${deg}deg)`);

    paintCanvas.style.display = st.is3DView || !st.showCanvas ? 'none' : 'block';
    paintCanvas.style.filter = filter;
    paintCanvas.style.transform = transforms.join(' ') || 'none';
    webglCanvas.style.display = scene3d.items.length || st.is3DView ? 'block' : 'none';

    const wrap = h('div.p3d-canvas-wrap' + (st.transparentCanvas ? '.checker' : ''), {
      style: { aspectRatio: `${st.canvasW} / ${st.canvasH}` },
      ondragover: (e) => e.preventDefault(),
      ondrop: (e) => {
        e.preventDefault();
        const f = e.dataTransfer?.files?.[0];
        if (f) void loadLocalImageFile(f);
      },
    },
      paintCanvas,
      webglCanvas,
      overlayCanvas,
      st.adj.vignette > 0 && !st.is3DView ? h('div.stp-vignette', { style: { opacity: String(st.adj.vignette / 100) } }) : null,
      st.is3DView ? h('span.stp-before-pill', '3D VIEW · Drag to orbit · Scroll to zoom · Shift+Drag to move object') : null,
    );

    fill(stage, wrap);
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
    // Active selection / Magic Select contextual panel takes top priority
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
            onclick: () => { st.selectMode = null; st.selectionBox = null; st.magicStrokes = []; clearOverlay(); renderLeft(); renderRight(); },
          }, 'Cancel'),
        ),
      );
      return;
    }

    if (st.selectMode === 'rect') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Selection'),
          h('p.muted.small', st.selectionBox
            ? `Selected ${Math.round(st.selectionBox.w)}×${Math.round(st.selectionBox.h)} px`
            : 'Drag a rectangle on the canvas to select a region.'),
          h('div.st3-grid2',
            h('button.btn.small', { type: 'button', disabled: !st.selectionBox, onclick: applyCropToSelection }, 'Crop to Selection'),
            h('button.btn.small', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                const cut = extractSelectionCanvas();
                if (!cut) return;
                const id = `sel_${Date.now().toString(36)}`;
                st.customStickers.push({ id, label: 'Sticker', image: cut, url: cut.toDataURL() });
                st.stickerId = id;
                st.selectMode = null;
                st.selectionBox = null;
                clearOverlay();
                st.tab = 'stickers';
                renderAll();
                toast('Created custom sticker from selection');
              },
            }, 'Make Sticker'),
            h('button.btn.small', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                const cut = extractSelectionCanvas();
                if (!cut) return;
                scene3d.addCutoutSticker3D(cut, '3D Selection');
                st.selectMode = null;
                st.selectionBox = null;
                clearOverlay();
                st.tab = 'shapes3d';
                renderAll();
                toast('Converted selection into a movable 3D object!');
              },
            }, 'Make 3D'),
            h('button.btn.small.danger', {
              type: 'button',
              disabled: !st.selectionBox,
              onclick: () => {
                const b = st.selectionBox;
                if (st.transparentCanvas) paintCtx.clearRect(b.x, b.y, b.w, b.h);
                else { paintCtx.fillStyle = '#ffffff'; paintCtx.fillRect(b.x, b.y, b.w, b.h); }
                pushHistory();
              },
            }, 'Delete Area'),
          ),
        ),
      );
      return;
    }

    if (st.tab === 'brushes') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Brushes (10 Paint 3D Tools)'),
          h('div.stp-presets',
            ...PAINT3D_BRUSHES.map((b) =>
              h('button.st3-pill' + (st.brushId === b.id ? '.active' : ''), {
                type: 'button',
                onclick: () => { st.brushId = b.id; st.brushSize = b.defaultSize; renderRight(); },
              }, b.label),
            ),
          ),
          sliderRow('Thickness (px)', st.brushSize, 1, 120, 1, (v) => { st.brushSize = v; }),
          sliderRow('Opacity (%)', st.opacity, 5, 100, 1, (v) => { st.opacity = v; }),
        ),
      );
      return;
    }

    if (st.tab === 'shapes2d') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', '2D Shapes (Drag on canvas)'),
          h('div.stp-presets',
            ...PAINT3D_2D_SHAPES.map(([id, label]) =>
              h('button.st3-pill' + (st.shape2d === id ? '.active' : ''), {
                type: 'button',
                onclick: () => { st.shape2d = id; renderRight(); },
              }, label),
            ),
          ),
          h('div.st3-grid2', { style: { marginTop: '8px' } },
            h('label.st3-check', h('input', { type: 'checkbox', checked: st.shapeFilled, onchange: (e) => { st.shapeFilled = e.target.checked; } }), 'Fill'),
            h('label.st3-check', h('input', { type: 'checkbox', checked: st.shapeStroked, onchange: (e) => { st.shapeStroked = e.target.checked; } }), 'Outline'),
          ),
          sliderRow('Line Thickness', st.shapeStrokeWidth, 1, 40, 1, (v) => { st.shapeStrokeWidth = v; }),
          sliderRow('Opacity (%)', st.opacity, 10, 100, 1, (v) => { st.opacity = v; }),
        ),
      );
      return;
    }

    if (st.tab === 'shapes3d') {
      const sel = scene3d.getSelected();
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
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
          h('div.st3-section-label', '3D Objects'),
          h('div.stp-presets',
            ...PAINT3D_3D_PRIMITIVES.map(([id, label]) =>
              h('button.st3-pill', {
                type: 'button',
                onclick: () => { scene3d.addPrimitive(id, st.color, st.finish, st.textureId); renderAll(); },
              }, label),
            ),
          ),
        ),
        h('div.st3-section',
          h('div.st3-section-label', '3D Models (Paint 3D Library)'),
          h('div.stp-presets',
            ...PAINT3D_3D_MODELS.map(([id, label]) =>
              h('button.st3-pill', {
                type: 'button',
                onclick: () => { scene3d.addStarterModel(id, st.color, st.finish, st.textureId); renderAll(); },
              }, label),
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
              sliderRow('Z-Depth', Number(sel.group.position.z.toFixed(1)), -4, 5, 0.1, (v) => {
                sel.group.position.z = v;
                scene3d.render();
              }),
              sliderRow('Scale', Number(sel.group.scale.x.toFixed(2)), 0.2, 3, 0.05, (v) => {
                sel.group.scale.set(v, v, v);
                scene3d.render();
              }),
              h('div.st3-grid2',
                h('button.btn.small', { type: 'button', onclick: () => { scene3d.duplicateSelected(); renderLeft(); renderRight(); } }, 'Duplicate'),
                h('button.btn.small.danger', { type: 'button', onclick: () => { scene3d.deleteSelected(); renderLeft(); renderRight(); } }, 'Delete'),
              ),
            )
          : null,
      );
      return;
    }

    if (st.tab === 'stickers') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Stickers (Click canvas or 3D object)'),
          h('div.p3d-sticker-grid',
            ...PAINT3D_STICKERS.map((s) =>
              h('button.p3d-sticker-btn' + (st.stickerId === s.id ? '.active' : ''), {
                type: 'button',
                title: s.label,
                onclick: () => { st.stickerId = s.id; renderRight(); },
              }, s.emoji),
            ),
            ...st.customStickers.map((s) =>
              h('button.p3d-sticker-btn' + (st.stickerId === s.id ? '.active' : ''), {
                type: 'button',
                title: s.label,
                onclick: () => { st.stickerId = s.id; renderRight(); },
              }, h('img', { src: s.url, alt: s.label, style: { width: '28px', height: '28px', objectFit: 'contain' } })),
            ),
          ),
          h('button.btn.small', { type: 'button', style: { marginTop: '8px' }, onclick: () => stickerFileInput.click() }, '+ Add Custom Sticker'),
          sliderRow('Sticker Size (px)', st.stickerSize, 32, 420, 4, (v) => { st.stickerSize = v; }),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Textures (3D Wrap or Fill Bucket)'),
          h('div.stp-presets',
            ...PAINT3D_TEXTURES.map((t) =>
              h('button.st3-pill' + (st.textureId === t.id ? '.active' : ''), {
                type: 'button',
                onclick: () => {
                  st.textureId = t.id;
                  if (scene3d.getSelected()) scene3d.updateSelectedMaterial({ texture: t.id, stickerCanvas: null });
                  renderRight();
                },
              }, t.label),
            ),
          ),
        ),
      );
      return;
    }

    if (st.tab === 'text') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', '2D & 3D Text'),
          h('div.st3-grid2',
            h('button.btn.small' + (st.textMode === '2d' ? '.primary' : ''), { type: 'button', onclick: () => { st.textMode = '2d'; renderRight(); } }, '2D Text'),
            h('button.btn.small' + (st.textMode === '3d' ? '.primary' : ''), { type: 'button', onclick: () => { st.textMode = '3d'; renderRight(); } }, '3D Text'),
          ),
          h('input.st3-text', {
            value: st.textValue,
            placeholder: 'Enter text…',
            oninput: (e) => { st.textValue = e.target.value; },
          }),
          sliderRow('Font Size', st.textSize, 14, 180, 2, (v) => { st.textSize = v; }),
          st.textMode === '2d'
            ? h('div', { style: { display: 'grid', gap: '8px' } },
                h('div.stp-presets',
                  h('button.st3-pill' + (st.textBold ? '.active' : ''), { type: 'button', onclick: () => { st.textBold = !st.textBold; renderRight(); } }, 'Bold'),
                  h('button.st3-pill' + (st.textItalic ? '.active' : ''), { type: 'button', onclick: () => { st.textItalic = !st.textItalic; renderRight(); } }, 'Italic'),
                  h('button.st3-pill' + (st.textUnderline ? '.active' : ''), { type: 'button', onclick: () => { st.textUnderline = !st.textUnderline; renderRight(); } }, 'Underline'),
                  h('button.st3-pill' + (st.textBg ? '.active' : ''), { type: 'button', onclick: () => { st.textBg = !st.textBg; renderRight(); } }, 'Box Fill'),
                ),
                h('p.muted.small', 'Click anywhere on the canvas to place your 2D text.'),
              )
            : h('button.btn.primary', {
                type: 'button',
                onclick: () => {
                  scene3d.add3DText(st.textValue.trim() || '3D TEXT', st.color, st.finish);
                  st.tab = 'shapes3d';
                  renderAll();
                  toast('Added 3D Text — drag or orbit in 3D View!');
                },
              }, 'Place 3D Text in Scene'),
        ),
      );
      return;
    }

    if (st.tab === 'effects') {
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', '3D Lighting Wheel'),
          renderLightingWheel(),
          sliderRow('Light Elevation (°)', st.lightElevation, -60, 85, 1, (v) => {
            st.lightElevation = v;
            scene3d.setLightWheel(st.lightAngle, st.lightElevation);
          }),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Paint 3D Filters & Lighting'),
          h('div.stp-presets',
            ...PAINT3D_EFFECTS.map((fx) =>
              h('button.st3-pill' + (st.adj.effect === fx.id ? '.active' : ''), {
                type: 'button',
                onclick: () => {
                  st.adj.effect = fx.id;
                  scene3d.setLightWheel(st.lightAngle, st.lightElevation, fx);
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

    if (st.tab === 'canvas') {
      const wInp = h('input.st3-num', { type: 'number', value: String(st.canvasW), min: '64', max: '4096' });
      const hInp = h('input.st3-num', { type: 'number', value: String(st.canvasH), min: '64', max: '4096' });
      fill(rightPanel,
        h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
          h('div.st3-section-label', 'Canvas'),
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: st.showCanvas, onchange: (e) => { st.showCanvas = e.target.checked; renderStage(); } }),
            'Show 2D canvas',
          ),
          h('label.st3-check',
            h('input', {
              type: 'checkbox',
              checked: st.transparentCanvas,
              onchange: (e) => { st.transparentCanvas = e.target.checked; renderStage(); },
            }),
            'Transparent canvas',
          ),
          h('div.st3-grid2',
            h('label.st3-field', h('span', 'Width (px)'), wInp),
            h('label.st3-field', h('span', 'Height (px)'), hInp),
          ),
          h('label.st3-check',
            h('input', { type: 'checkbox', checked: st.resizeImageWithCanvas, onchange: (e) => { st.resizeImageWithCanvas = e.target.checked; } }),
            'Resize image with canvas',
          ),
          h('button.btn.small.primary', {
            type: 'button',
            onclick: () => resizeCanvasUser(Number(wInp.value) || st.canvasW, Number(hInp.value) || st.canvasH),
          }, 'Apply Canvas Size'),
        ),
        h('div.st3-section',
          h('div.st3-section-label', 'Crop & Transform'),
          h('div.stp-presets',
            ...CROP_RATIOS.map(([id, label]) =>
              h('button.st3-pill', { type: 'button', onclick: () => applyAspectCrop(id) }, label),
            ),
          ),
          h('div.st3-grid2', { style: { marginTop: '8px' } },
            h('button.btn.small', { type: 'button', onclick: () => { st.adj.rotate = (st.adj.rotate - 90 + 360) % 360; renderStage(); } }, '↺ -90°'),
            h('button.btn.small', { type: 'button', onclick: () => { st.adj.rotate = (st.adj.rotate + 90) % 360; renderStage(); } }, '↻ +90°'),
            h('button.btn.small', { type: 'button', onclick: () => { st.adj.flipX = !st.adj.flipX; renderStage(); } }, 'Flip H'),
            h('button.btn.small', { type: 'button', onclick: () => { st.adj.flipY = !st.adj.flipY; renderStage(); } }, 'Flip V'),
          ),
        ),
      );
      return;
    }

    // Photo Adjustments & Export tab
    fill(rightPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Photo Light & Color'),
        sliderRow('Exposure (EV)', st.adj.exposure, -2, 2, 0.1, (v) => { st.adj.exposure = v; renderStage(); }),
        sliderRow('Brightness', st.adj.brightness, -100, 100, 1, (v) => { st.adj.brightness = v; renderStage(); }),
        sliderRow('Contrast', st.adj.contrast, -100, 100, 1, (v) => { st.adj.contrast = v; renderStage(); }),
        sliderRow('Saturation', st.adj.saturation, -100, 100, 1, (v) => { st.adj.saturation = v; renderStage(); }),
        sliderRow('Temperature', st.adj.temperature, -100, 100, 1, (v) => { st.adj.temperature = v; renderStage(); }),
        sliderRow('Blur', st.adj.blur, 0, 20, 0.5, (v) => { st.adj.blur = v; renderStage(); }),
        sliderRow('Vignette', st.adj.vignette, 0, 100, 5, (v) => { st.adj.vignette = v; renderStage(); }),
        sliderRow('Straighten (°)', st.adj.straighten, -45, 45, 1, (v) => { st.adj.straighten = v; renderStage(); }),
        h('button.btn.small', { type: 'button', onclick: () => { st.adj = defaultAdjustments(); renderAll(); } }, 'Reset Adjustments'),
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
    renderRight();
  }

  // Initialize blank white Paint 3D canvas or load library photo
  clearCanvasToDefault();
  pushHistory();

  if (Number.isInteger(photoIdParam) && photoIdParam > 0) {
    try {
      const p = await api(`/api/studio/photo/library/${photoIdParam}`);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => drawImageToCanvas(img, p.name, { kind: 'library', photoId: p.id, name: p.name, url: p.full });
      img.src = p.full;
    } catch (err) {
      toast(err.message || 'Could not load photo', 'error');
    }
  }

  const onKeyDown = (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  renderAll();

  return {
    el: root,
    title: 'Photo Studio',
    cleanup() {
      window.removeEventListener('keydown', onKeyDown);
      st.replaying = false;
      for (const s of st.customStickers) {
        if (s.url?.startsWith('blob:')) URL.revokeObjectURL(s.url);
      }
      scene3d.dispose();
    },
  };
}
