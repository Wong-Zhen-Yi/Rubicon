// Pure 2D image editing helpers for Rubicon Photo Studio:
// Windows Paint, Snipping Tool, and Photos parity (interactive crop, ruler snap,
// redact/blur/pixelate, spot heal, 1-click background remove/blur/replace, auto-enhance, skew).

export const CROP_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** Minimum scale factor so rotating a W×H rectangle by `deg` leaves no empty corner wedges. */
export function computeStraightenScale(w, h, deg) {
  const rad = (Math.abs(deg || 0) * Math.PI) / 180;
  if (rad < 1e-4) return 1;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const scaleW = (w * c + h * s) / Math.max(1, w);
  const scaleH = (h * c + w * s) / Math.max(1, h);
  return Math.max(scaleW, scaleH);
}

/** Hit-test an interactive crop rectangle (returns handle id, 'move', or null). */
export function hitTestCropHandle(box, pt, hitRadius = 14) {
  if (!box) return null;
  const { x, y, w, h } = box;
  const pts = {
    nw: [x, y],
    n: [x + w / 2, y],
    ne: [x + w, y],
    e: [x + w, y + h / 2],
    se: [x + w, y + h],
    s: [x + w / 2, y + h],
    sw: [x, y + h],
    w: [x, y + h / 2],
  };
  for (const [id, [hx, hy]] of Object.entries(pts)) {
    if (Math.hypot(pt.x - hx, pt.y - hy) <= hitRadius) return id;
  }
  if (pt.x >= x && pt.x <= x + w && pt.y >= y && pt.y <= y + h) return 'move';
  return null;
}

export function cropCursorForHandle(handle) {
  switch (handle) {
    case 'nw': case 'se': return 'nwse-resize';
    case 'ne': case 'sw': return 'nesw-resize';
    case 'n': case 's': return 'ns-resize';
    case 'e': case 'w': return 'ew-resize';
    case 'move': return 'move';
    default: return 'crosshair';
  }
}

/** Fit an aspect ratio (e.g. '16:9', '1:1', 'original', 'free') centered inside canvasW×canvasH. */
export function makeCenteredCropBox(canvasW, canvasH, ratio) {
  if (!ratio || ratio === 'free' || ratio === 'none') {
    const padX = Math.round(canvasW * 0.06);
    const padY = Math.round(canvasH * 0.06);
    return { x: padX, y: padY, w: Math.max(24, canvasW - padX * 2), h: Math.max(24, canvasH - padY * 2) };
  }
  let target = canvasW / Math.max(1, canvasH);
  if (ratio !== 'original') {
    const [rw, rh] = ratio.split(':').map(Number);
    if (rw > 0 && rh > 0) target = rw / rh;
  }
  let w = canvasW;
  let h = canvasH;
  if (canvasW / canvasH > target) {
    w = Math.round(canvasH * target);
  } else {
    h = Math.round(canvasW / target);
  }
  return {
    x: Math.round((canvasW - w) / 2),
    y: Math.round((canvasH - h) / 2),
    w: Math.max(24, w),
    h: Math.max(24, h),
  };
}

/** Update crop box during drag while respecting bounds and optional aspect ratio. */
export function updateCropBox(origBox, handle, dx, dy, canvasW, canvasH, aspectRatio) {
  const minSize = 24;
  let { x, y, w, h } = origBox;

  if (handle === 'move') {
    x = Math.max(0, Math.min(canvasW - w, Math.round(x + dx)));
    y = Math.max(0, Math.min(canvasH - h, Math.round(y + dy)));
    return { x, y, w, h };
  }

  let left = x;
  let right = x + w;
  let top = y;
  let bottom = y + h;

  if (handle.includes('w')) left = Math.max(0, Math.min(right - minSize, left + dx));
  if (handle.includes('e')) right = Math.min(canvasW, Math.max(left + minSize, right + dx));
  if (handle.includes('n')) top = Math.max(0, Math.min(bottom - minSize, top + dy));
  if (handle.includes('s')) bottom = Math.min(canvasH, Math.max(top + minSize, bottom + dy));

  let nw = right - left;
  let nh = bottom - top;

  if (aspectRatio && aspectRatio > 0) {
    if (handle === 'n' || handle === 's') {
      nw = Math.min(canvasW, Math.max(minSize, nh * aspectRatio));
      const cx = (left + right) / 2;
      left = Math.max(0, Math.min(canvasW - nw, cx - nw / 2));
      right = left + nw;
      nh = nw / aspectRatio;
      if (handle === 'n') top = bottom - nh;
      else bottom = top + nh;
    } else if (handle === 'e' || handle === 'w') {
      nh = Math.min(canvasH, Math.max(minSize, nw / aspectRatio));
      const cy = (top + bottom) / 2;
      top = Math.max(0, Math.min(canvasH - nh, cy - nh / 2));
      bottom = top + nh;
      nw = nh * aspectRatio;
      if (handle === 'w') left = right - nw;
      else right = left + nw;
    } else {
      // Corner drag: fit inside dragged bounds keeping opposite corner anchored
      const fitH = nw / aspectRatio;
      if (fitH <= nh) {
        nh = Math.max(minSize, fitH);
      } else {
        nw = Math.max(minSize, nh * aspectRatio);
      }
      if (handle.includes('w')) left = right - nw;
      else right = left + nw;
      if (handle.includes('n')) top = bottom - nh;
      else bottom = top + nh;
      if (left < 0) {
        left = 0;
        nw = right;
        nh = nw / aspectRatio;
        if (handle.includes('n')) top = bottom - nh;
        else bottom = top + nh;
      }
      if (top < 0) {
        top = 0;
        nh = bottom;
        nw = nh * aspectRatio;
        if (handle.includes('w')) left = right - nw;
        else right = left + nw;
      }
      if (right > canvasW) {
        right = canvasW;
        nw = right - left;
        nh = nw / aspectRatio;
        if (handle.includes('n')) top = bottom - nh;
        else bottom = top + nh;
      }
      if (bottom > canvasH) {
        bottom = canvasH;
        nh = bottom - top;
        nw = nh * aspectRatio;
        if (handle.includes('w')) left = right - nw;
        else right = left + nw;
      }
    }
  }

  return {
    x: Math.max(0, Math.round(left)),
    y: Math.max(0, Math.round(top)),
    w: Math.max(minSize, Math.round(right - left)),
    h: Math.max(minSize, Math.round(bottom - top)),
  };
}

/** Draw darkened outside mask, crisp crop frame, rule-of-thirds grid, 8 handles, and size badge. */
export function drawCropOverlay(ctx, canvasW, canvasH, box) {
  if (!box) return;
  const { x, y, w, h } = box;
  const scale = Math.max(1, Math.min(canvasW, canvasH) / 720);

  ctx.save();
  // Darkened exterior mask
  ctx.fillStyle = 'rgba(8, 11, 18, 0.58)';
  ctx.beginPath();
  ctx.rect(0, 0, canvasW, canvasH);
  ctx.rect(x, y, w, h);
  ctx.fill('evenodd');

  // Rule of thirds lines
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.36)';
  ctx.lineWidth = 1 * scale;
  ctx.beginPath();
  ctx.moveTo(x + w / 3, y); ctx.lineTo(x + w / 3, y + h);
  ctx.moveTo(x + (w * 2) / 3, y); ctx.lineTo(x + (w * 2) / 3, y + h);
  ctx.moveTo(x, y + h / 3); ctx.lineTo(x + w, y + h / 3);
  ctx.moveTo(x, y + (h * 2) / 3); ctx.lineTo(x + w, y + (h * 2) / 3);
  ctx.stroke();

  // Outer border
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2 * scale;
  ctx.strokeRect(x, y, w, h);

  // Corner L-brackets & edge pills
  const hs = 6.5 * scale;
  const handles = [
    [x, y], [x + w / 2, y], [x + w, y],
    [x + w, y + h / 2], [x + w, y + h],
    [x + w / 2, y + h], [x, y + h], [x, y + h / 2],
  ];
  for (const [hx, hy] of handles) {
    ctx.fillStyle = '#f2b544';
    ctx.strokeStyle = '#14171f';
    ctx.lineWidth = 1.8 * scale;
    ctx.beginPath();
    ctx.arc(hx, hy, hs, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // Dimension label pill
  const label = `${Math.round(w)} × ${Math.round(h)}`;
  const fontSize = Math.round(13 * scale);
  ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
  const tw = ctx.measureText(label).width;
  const padX = 8 * scale;
  const pillH = fontSize + 8 * scale;
  const pillW = tw + padX * 2;
  const px = Math.max(6, Math.min(canvasW - pillW - 6, x + (w - pillW) / 2));
  const py = y > pillH + 10 ? y - pillH - 6 : y + 8;
  ctx.fillStyle = 'rgba(14, 17, 25, 0.88)';
  ctx.beginPath();
  ctx.roundRect(px, py, pillW, pillH, 6 * scale);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillText(label, px + pillW / 2, py + pillH / 2);
  ctx.restore();
}

/** Snipping Tool straight-edge ruler: draw overlay and snap nearby brush strokes along its edge. */
export function drawRulerOverlay(ctx, ruler, canvasW, canvasH) {
  if (!ruler?.visible) return;
  const len = Math.hypot(canvasW, canvasH) * 0.9;
  const rad = (ruler.angle * Math.PI) / 180;
  const halfH = 26;
  ctx.save();
  ctx.translate(ruler.x, ruler.y);
  ctx.rotate(rad);
  ctx.fillStyle = 'rgba(24, 30, 44, 0.78)';
  ctx.strokeStyle = '#f2b544';
  ctx.lineWidth = 2;
  ctx.fillRect(-len / 2, -halfH, len, halfH * 2);
  ctx.strokeRect(-len / 2, -halfH, len, halfH * 2);
  // Tick marks along top & bottom edges
  ctx.strokeStyle = 'rgba(255,255,255,0.6)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let tx = -Math.floor(len / 2); tx <= len / 2; tx += 12) {
    const major = tx % 60 === 0;
    const tickLen = major ? 12 : 6;
    ctx.moveTo(tx, -halfH); ctx.lineTo(tx, -halfH + tickLen);
    ctx.moveTo(tx, halfH); ctx.lineTo(tx, halfH - tickLen);
  }
  ctx.stroke();
  // Angle readout at center
  ctx.fillStyle = '#ffffff';
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${Math.round(ruler.angle)}°`, 0, 0);
  ctx.restore();
}

export function hitTestRuler(ruler, pt) {
  if (!ruler?.visible) return false;
  const rad = -(ruler.angle * Math.PI) / 180;
  const dx = pt.x - ruler.x;
  const dy = pt.y - ruler.y;
  const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
  return Math.abs(ly) <= 28;
}

export function snapPointToRuler(ruler, pt, snapDist = 28) {
  if (!ruler?.visible) return pt;
  const rad = (ruler.angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = pt.x - ruler.x;
  const dy = pt.y - ruler.y;
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;
  const halfH = 26;
  if (Math.abs(Math.abs(ly) - halfH) <= snapDist) {
    const snappedLy = ly < 0 ? -halfH : halfH;
    return {
      x: ruler.x + lx * cos - snappedLy * sin,
      y: ruler.y + lx * sin + snappedLy * cos,
    };
  }
  return pt;
}

/** Snipping Tool Redact / Blur / Pixelate region helper. */
export function applyRedactRegion(ctx, box, mode = 'blackout', strength = 12) {
  const x = Math.max(0, Math.floor(box.x));
  const y = Math.max(0, Math.floor(box.y));
  const w = Math.min(ctx.canvas.width - x, Math.ceil(box.w));
  const h = Math.min(ctx.canvas.height - y, Math.ceil(box.h));
  if (w < 2 || h < 2) return;

  if (mode === 'blackout') {
    ctx.save();
    ctx.fillStyle = '#0c0e14';
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    return;
  }

  if (mode === 'pixelate') {
    const block = Math.max(4, Math.round(strength));
    const sw = Math.max(1, Math.round(w / block));
    const sh = Math.max(1, Math.round(h / block));
    const tmp = document.createElement('canvas');
    tmp.width = sw;
    tmp.height = sh;
    const tctx = tmp.getContext('2d');
    tctx.imageSmoothingEnabled = true;
    tctx.drawImage(ctx.canvas, x, y, w, h, 0, 0, sw, sh);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, sw, sh, x, y, w, h);
    ctx.restore();
    return;
  }

  // Blur region
  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  const tctx = tmp.getContext('2d');
  tctx.filter = `blur(${Math.max(2, Math.round(strength))}px)`;
  tctx.drawImage(ctx.canvas, x, y, w, h, 0, 0, w, h);
  ctx.save();
  ctx.drawImage(tmp, x, y);
  ctx.restore();
}

/** Spot Heal / Blemish Eraser: fills a circular patch by interpolating from its surrounding ring. */
export function applySpotHeal(ctx, cx, cy, radius = 18) {
  const r = Math.max(4, Math.round(radius));
  const pad = Math.max(6, Math.round(r * 0.55));
  const x0 = Math.max(0, Math.floor(cx - r - pad));
  const y0 = Math.max(0, Math.floor(cy - r - pad));
  const x1 = Math.min(ctx.canvas.width, Math.ceil(cx + r + pad));
  const y1 = Math.min(ctx.canvas.height, Math.ceil(cy + r + pad));
  const bw = x1 - x0;
  const bh = y1 - y0;
  if (bw < 4 || bh < 4) return;

  const img = ctx.getImageData(x0, y0, bw, bh);
  const src = new Uint8ClampedArray(img.data);
  const out = img.data;
  const lx = cx - x0;
  const ly = cy - y0;

  // Collect ring samples around perimeter (r .. r+pad)
  const ring = [];
  for (let py = 0; py < bh; py++) {
    for (let px = 0; px < bw; px++) {
      const dist = Math.hypot(px - lx, py - ly);
      if (dist >= r && dist <= r + pad) {
        const idx = (py * bw + px) * 4;
        if (src[idx + 3] > 10) {
          ring.push([px, py, src[idx], src[idx + 1], src[idx + 2], src[idx + 3]]);
        }
      }
    }
  }
  if (!ring.length) return;

  // Subsample ring for fast smooth IDW interpolation
  const step = Math.max(1, Math.floor(ring.length / 64));
  const samples = [];
  for (let i = 0; i < ring.length; i += step) samples.push(ring[i]);

  for (let py = 0; py < bh; py++) {
    for (let px = 0; px < bw; px++) {
      const dist = Math.hypot(px - lx, py - ly);
      if (dist > r) continue;
      let wr = 0, wg = 0, wb = 0, wa = 0, wsum = 0;
      for (const [sx, sy, sr, sg, sb, sa] of samples) {
        const d2 = (px - sx) * (px - sx) + (py - sy) * (py - sy) + 1;
        const w = 1 / d2;
        wr += sr * w;
        wg += sg * w;
        wb += sb * w;
        wa += sa * w;
        wsum += w;
      }
      if (wsum <= 0) continue;
      // Soft feather near outer 25% of radius
      const edgeBlend = dist > r * 0.72 ? Math.max(0, (r - dist) / (r * 0.28)) : 1;
      const idx = (py * bw + px) * 4;
      out[idx] = Math.round(src[idx] * (1 - edgeBlend) + (wr / wsum) * edgeBlend);
      out[idx + 1] = Math.round(src[idx + 1] * (1 - edgeBlend) + (wg / wsum) * edgeBlend);
      out[idx + 2] = Math.round(src[idx + 2] * (1 - edgeBlend) + (wb / wsum) * edgeBlend);
      out[idx + 3] = Math.round(src[idx + 3] * (1 - edgeBlend) + (wa / wsum) * edgeBlend);
    }
  }
  ctx.putImageData(img, x0, y0);
}

/** 1-click Auto Enhance (Windows Photos parity): percentile contrast stretch + subtle saturation lift. */
export function autoEnhanceCanvas(ctx) {
  const { width, height } = ctx.canvas;
  const img = ctx.getImageData(0, 0, width, height);
  const d = img.data;
  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);
  let opaque = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 16) continue;
    histR[d[i]]++;
    histG[d[i + 1]]++;
    histB[d[i + 2]]++;
    opaque++;
  }
  if (opaque < 32) return false;

  const pct = (hist, fraction) => {
    const target = opaque * fraction;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return 255;
  };

  const loR = pct(histR, 0.015), hiR = Math.max(loR + 24, pct(histR, 0.985));
  const loG = pct(histG, 0.015), hiG = Math.max(loG + 24, pct(histG, 0.985));
  const loB = pct(histB, 0.015), hiB = Math.max(loB + 24, pct(histB, 0.985));

  const mapChannel = (v, lo, hi) => {
    const stretched = ((v - lo) / (hi - lo)) * 255;
    // Blend 75% stretched + 25% original so results look natural
    return Math.max(0, Math.min(255, Math.round(v * 0.25 + stretched * 0.75)));
  };

  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 16) continue;
    let r = mapChannel(d[i], loR, hiR);
    let g = mapChannel(d[i + 1], loG, hiG);
    let b = mapChannel(d[i + 2], loB, hiB);
    // Gentle +10% vibrance boost
    const avg = (r + g + b) / 3;
    r = Math.max(0, Math.min(255, Math.round(avg + (r - avg) * 1.1)));
    g = Math.max(0, Math.min(255, Math.round(avg + (g - avg) * 1.1)));
    b = Math.max(0, Math.min(255, Math.round(avg + (b - avg) * 1.1)));
    d[i] = r; d[i + 1] = g; d[i + 2] = b;
  }
  ctx.putImageData(img, 0, 0);
  return true;
}

/** Build a soft background mask (1 = foreground, 0 = background) via border color distance + flood fill. */
function computeForegroundMask(canvas, sensitivity = 42) {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, w, h).data;
  const total = w * h;

  // Sample border palette (4 corners + mid-edges)
  const seeds = [];
  const stepX = Math.max(1, Math.floor(w / 24));
  const stepY = Math.max(1, Math.floor(h / 24));
  const addSeed = (x, y) => {
    const idx = (y * w + x) * 4;
    if (data[idx + 3] > 20) seeds.push([data[idx], data[idx + 1], data[idx + 2]]);
  };
  for (let x = 0; x < w; x += stepX) { addSeed(x, 0); addSeed(x, h - 1); }
  for (let y = 0; y < h; y += stepY) { addSeed(0, y); addSeed(w - 1, y); }

  const isBgColor = (r, g, b) => {
    const thr2 = sensitivity * sensitivity * 2.4;
    for (let i = 0; i < seeds.length; i++) {
      const dr = r - seeds[i][0];
      const dg = g - seeds[i][1];
      const db = b - seeds[i][2];
      if (dr * dr + dg * dg + db * db <= thr2) return true;
    }
    return false;
  };

  // Flood fill from all border pixels matching background palette
  const bg = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const tryPush = (x, y) => {
    const p = y * w + x;
    if (bg[p]) return;
    const idx = p * 4;
    if (data[idx + 3] < 20 || isBgColor(data[idx], data[idx + 1], data[idx + 2])) {
      bg[p] = 1;
      queue[tail++] = p;
    }
  };
  for (let x = 0; x < w; x++) { tryPush(x, 0); tryPush(x, h - 1); }
  for (let y = 0; y < h; y++) { tryPush(0, y); tryPush(w - 1, y); }

  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    const y = (p - x) / w;
    if (x > 0) tryPush(x - 1, y);
    if (x + 1 < w) tryPush(x + 1, y);
    if (y > 0) tryPush(x, y - 1);
    if (y + 1 < h) tryPush(x, y + 1);
  }

  // Soft 1px feather around edges
  const fg = new Float32Array(total);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (bg[p]) { fg[p] = 0; continue; }
      let bgNeighbors = 0;
      if (x > 0 && bg[p - 1]) bgNeighbors++;
      if (x + 1 < w && bg[p + 1]) bgNeighbors++;
      if (y > 0 && bg[p - w]) bgNeighbors++;
      if (y + 1 < h && bg[p + w]) bgNeighbors++;
      fg[p] = bgNeighbors > 0 ? Math.max(0.35, 1 - bgNeighbors * 0.16) : 1;
    }
  }
  return fg;
}

/** 1-click Background Remove / Blur / Solid Replace (Windows Paint & Photos parity). */
export function applyBackgroundAction(ctx, mode = 'remove', { sensitivity = 42, blurPx = 14, replaceColor = '#1e293b' } = {}) {
  const canvas = ctx.canvas;
  const w = canvas.width;
  const h = canvas.height;
  const fg = computeForegroundMask(canvas, sensitivity);
  const orig = ctx.getImageData(0, 0, w, h);

  if (mode === 'remove') {
    for (let p = 0; p < w * h; p++) {
      orig.data[p * 4 + 3] = Math.round(orig.data[p * 4 + 3] * fg[p]);
    }
    ctx.putImageData(orig, 0, 0);
    return;
  }

  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = w;
  bgCanvas.height = h;
  const bctx = bgCanvas.getContext('2d');
  if (mode === 'blur') {
    bctx.filter = `blur(${Math.max(4, blurPx)}px)`;
    bctx.drawImage(canvas, 0, 0);
  } else {
    bctx.fillStyle = replaceColor;
    bctx.fillRect(0, 0, w, h);
  }
  const bgData = bctx.getImageData(0, 0, w, h).data;
  const out = orig.data;
  for (let p = 0; p < w * h; p++) {
    const a = fg[p];
    if (a >= 0.999) continue;
    const i = p * 4;
    out[i] = Math.round(out[i] * a + bgData[i] * (1 - a));
    out[i + 1] = Math.round(out[i + 1] * a + bgData[i + 1] * (1 - a));
    out[i + 2] = Math.round(out[i + 2] * a + bgData[i + 2] * (1 - a));
    out[i + 3] = Math.max(out[i + 3], bgData[i + 3]);
  }
  ctx.putImageData(orig, 0, 0);
}

/** MS Paint Resize & Skew: applies horizontal & vertical skew angles to a canvas. */
export function applySkewToCanvas(ctx, skewXDeg = 0, skewYDeg = 0, transparent = false) {
  if (!skewXDeg && !skewYDeg) return;
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const snap = document.createElement('canvas');
  snap.width = w;
  snap.height = h;
  snap.getContext('2d').drawImage(ctx.canvas, 0, 0);

  const tx = Math.tan((Math.max(-60, Math.min(60, skewXDeg)) * Math.PI) / 180);
  const ty = Math.tan((Math.max(-60, Math.min(60, skewYDeg)) * Math.PI) / 180);

  ctx.clearRect(0, 0, w, h);
  if (!transparent) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
  }
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.transform(1, ty, tx, 1, 0, 0);
  ctx.drawImage(snap, -w / 2, -h / 2);
  ctx.restore();
}

/** Apply Highlights, Shadows, Tint, and Sharpness (pixel pass for Adjust export / bake). */
export function applyToneAdjustmentsToCanvas(ctx, adj) {
  const hi = Number(adj?.highlights || 0);
  const sh = Number(adj?.shadows || 0);
  const tint = Number(adj?.tint || 0);
  const sharp = Number(adj?.sharpness || 0);
  if (!hi && !sh && !tint && !sharp) return;

  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;

  if (hi || sh || tint) {
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      let r = d[i], g = d[i + 1], b = d[i + 2];
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      let delta = 0;
      if (sh) delta += sh * 0.9 * (1 - lum) * (1 - lum);
      if (hi) delta += hi * 0.9 * lum * lum;
      r += delta + tint * 0.35;
      g += delta - tint * 0.55;
      b += delta + tint * 0.35;
      d[i] = Math.max(0, Math.min(255, Math.round(r)));
      d[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      d[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }

  if (sharp > 0) {
    const src = new Uint8ClampedArray(d);
    const amount = (sharp / 100) * 1.4;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = (y * w + x) * 4;
        if (src[i + 3] === 0) continue;
        for (let c = 0; c < 3; c++) {
          const center = src[i + c];
          const avg = (src[i - 4 + c] + src[i + 4 + c] + src[i - w * 4 + c] + src[i + w * 4 + c]) * 0.25;
          d[i + c] = Math.max(0, Math.min(255, Math.round(center + (center - avg) * amount)));
        }
      }
    }
  }

  ctx.putImageData(img, 0, 0);
}
