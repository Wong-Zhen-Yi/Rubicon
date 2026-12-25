// Compares a posed 3D model with a figure in a picture (concept art, a sketch, a photo): both become solid outlines
// of the same height. Loaded only by the headless render page.
import { modelSilhouette } from './model-3d.js';
import { bestShift, compareShapes, extractFigure, fillHoles, maskBox, scaleToHeight } from './outline-geom.js';

/** Told apart by lightness as well as by hue, so they work for colour-blind readers too. */
const COLORS = { shared: '#3d434d', onlyModel: '#1f8fff', onlyDrawing: '#ff8a00' };
const MOST_PIXELS = 2400;

const canvasOf = (w, h) => {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
};

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

async function loadPicture(src, what) {
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch {
    throw new Error(`${what} could not be read as a picture. Use a PNG, JPEG or WebP file.`);
  }
  return img;
}

/** The crop in whole pixels of the upright picture. */
function cropBox(crop, normalized, w, h) {
  if (!crop) return { left: 0, top: 0, width: w, height: h };
  const [kx, ky] = normalized || crop.normalized ? [w, h] : [1, 1];
  const left = Math.max(0, Math.round(crop.left * kx));
  const top = Math.max(0, Math.round(crop.top * ky));
  const right = Math.min(w, Math.round((crop.left + crop.width) * kx));
  const bottom = Math.min(h, Math.round((crop.top + crop.height) * ky));
  if (!(right - left >= 8 && bottom - top >= 8)) throw new Error(`The crop leaves nothing of the picture, which is ${w} x ${h} pixels.`);
  return { left, top, width: right - left, height: bottom - top };
}

/** Black where `colorOf` gives a colour for (x, y), drawn at (left, top) on `ctx`. */
function paint(ctx, left, top, width, height, colorOf) {
  const tile = canvasOf(width, height);
  const tctx = tile.getContext('2d');
  const image = tctx.createImageData(width, height);
  for (let y = 0, p = 0; y < height; y++) {
    for (let x = 0; x < width; x++, p += 4) {
      const c = colorOf(x, y);
      if (!c) continue;
      image.data[p] = c[0];
      image.data[p + 1] = c[1];
      image.data[p + 2] = c[2];
      image.data[p + 3] = 255;
    }
  }
  tctx.putImageData(image, 0, 0);
  ctx.drawImage(tile, left, top);
}

/** The picture as cropped, with the outline found on it and a ruler in the picture's own pixels, for placing `erase`. */
function pictureTile(img, crop, figure, w, h, height) {
  const width = Math.max(1, Math.round((crop.width * height) / crop.height));
  const tile = canvasOf(width, height);
  const ctx = tile.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, crop.left, crop.top, crop.width, crop.height, 0, 0, width, height);
  const { mask } = figure;
  const at = (x, y) => {
    const px = Math.floor(((x + 0.5) * w) / width);
    const py = Math.floor(((y + 0.5) * h) / height);
    return px >= 0 && py >= 0 && px < w && py < h ? mask[py * w + px] : 0;
  };
  paint(ctx, 0, 0, width, height, (x, y) => (at(x, y) && (!at(x - 2, y) || !at(x + 2, y) || !at(x, y - 2) || !at(x, y + 2)) ? [255, 0, 200] : null));
  const scale = height / crop.height;
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000].find((s) => s * scale >= height / 14) ?? 5000;
  ctx.font = `600 ${Math.round(height * 0.017)}px system-ui, sans-serif`;
  ctx.lineWidth = 1;
  const label = (text, x, y) => {
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(255,255,255,0.8)';
    ctx.fillRect(x, y, tw + 6, height * 0.024);
    ctx.fillStyle = '#111';
    ctx.textBaseline = 'top';
    ctx.fillText(text, x + 3, y + height * 0.003);
  };
  ctx.strokeStyle = 'rgba(0,120,255,0.35)';
  for (let v = Math.ceil(crop.left / step) * step; v < crop.left + crop.width; v += step) {
    const x = (v - crop.left) * scale;
    ctx.strokeRect(x, 0, 0, height);
    label(String(v), x, 0);
  }
  for (let v = Math.ceil(crop.top / step) * step; v < crop.top + crop.height; v += step) {
    const y = (v - crop.top) * scale;
    ctx.strokeRect(0, y, width, 0);
    if (y > height * 0.03) label(String(v), 0, y);
  }
  return tile;
}

function drawSheet({ model, drawing, shapes, result, picture, labels }) {
  const H = model.height;
  const pad = Math.round(H * 0.05);
  const font = Math.round(H * 0.03);
  const head = pad + font * 2;
  const foot = pad + Math.round(font * 1.8);
  const overLeft = Math.min(0, result.shift);
  const overWidth = Math.max(model.width, drawing.width + result.shift) - overLeft;
  const callout = result.differences.length ? Math.round(font * 5.2) : 0;
  const legend = font * 23;
  const overlayWidth = Math.max(overWidth + 2 * callout, legend);
  const titles = labels ? ['Model', 'Drawing', 'Both'] : ['', '', ''];
  const columns = [
    { width: Math.max(model.width, font * 4), title: titles[0], draw: (ctx, x, y, w) => paint(ctx, x + Math.round((w - model.width) / 2), y, model.width, H, (px, py) => (shapes.model[py * model.width + px] ? [0, 0, 0] : null)) },
    { width: Math.max(drawing.width, font * 4), title: titles[1], draw: (ctx, x, y, w) => paint(ctx, x + Math.round((w - drawing.width) / 2), y, drawing.width, H, (px, py) => (shapes.drawing[py * drawing.width + px] ? [0, 0, 0] : null)) },
    {
      width: overlayWidth, title: titles[2], draw: (ctx, x, y, w) => {
        const left = x + Math.round((w - overWidth) / 2);
        const [both, onlyA, onlyB] = [COLORS.shared, COLORS.onlyModel, COLORS.onlyDrawing].map(rgb);
        paint(ctx, left, y, overWidth, H, (px, py) => {
          const ax = px + overLeft;
          const bx = ax - result.shift;
          const a = ax >= 0 && ax < model.width && shapes.model[py * model.width + ax];
          const b = bx >= 0 && bx < drawing.width && shapes.drawing[py * drawing.width + bx];
          return a ? (b ? both : onlyA) : b ? onlyB : null;
        });
        ctx.font = `600 ${Math.round(font * 0.8)}px system-ui, sans-serif`;
        ctx.textBaseline = 'middle';
        const used = { left: [], right: [] };
        result.differences.forEach((d, i) => {
          const isLeft = d.side === 'left';
          const row = y + d.row;
          let ty = row;
          // Keep callouts on one side from covering each other.
          for (let tries = 0; tries < 20 && used[d.side].some((u) => Math.abs(u - ty) < font * 1.1); tries++) ty += font * 1.1;
          used[d.side].push(ty);
          const edge = left - overLeft + (isLeft ? Math.min(d.model, d.drawing) : Math.max(d.model, d.drawing));
          const text = `${i + 1}: ${d.peak > 0 ? '+' : '−'}${((Math.abs(d.peak) / H) * 100).toFixed(1)}%`;
          const tx = isLeft ? left - font * 0.8 : left + overWidth + font * 0.8;
          ctx.strokeStyle = '#8a919e';
          ctx.lineWidth = Math.max(1, H / 700);
          ctx.beginPath();
          ctx.moveTo(edge + (isLeft ? -3 : 3), row);
          ctx.lineTo(tx, ty);
          ctx.stroke();
          ctx.textAlign = isLeft ? 'right' : 'left';
          ctx.fillStyle = d.peak > 0 ? '#0b62bd' : '#b25600';
          ctx.fillText(text, tx + (isLeft ? -4 : 4), ty);
        });
        if (labels) {
          let lx = x + Math.max(0, Math.round((w - legend) / 2));
          const ly = y + H + pad / 2 + font;
          ctx.textAlign = 'left';
          for (const [name, color] of [['shared', COLORS.shared], ['only model', COLORS.onlyModel], ['only drawing', COLORS.onlyDrawing]]) {
            ctx.fillStyle = color;
            ctx.fillRect(lx, ly - font / 2, font, font);
            ctx.fillStyle = '#111';
            ctx.fillText(name, lx + font * 1.4, ly);
            lx += font * 2.6 + ctx.measureText(name).width;
          }
        }
      },
    },
    ...(picture ? [{ width: picture.width, title: labels ? 'Found in the picture' : '', draw: (ctx, x, y) => ctx.drawImage(picture, x, y) }] : []),
  ];
  const canvas = canvasOf(columns.reduce((s, c) => s + c.width + pad, pad), H + head + foot);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  let x = pad;
  for (const c of columns) {
    ctx.fillStyle = '#111';
    ctx.font = `700 ${font}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(c.title, x + c.width / 2, pad / 2 + font);
    c.draw(ctx, x, head, c.width);
    x += c.width + pad;
  }
  return canvas;
}

/** See `compare_3d_to_drawing`. `pictureUrl` is served by the render session. */
export async function compareModelToDrawing(entry, pictureUrl, opts = {}) {
  const H = Math.max(200, Math.min(2000, Math.round(Number(opts.height ?? 1000))));
  const holes = opts.holes === 'keep' ? 'keep' : 'fill';

  // The picture first: it is quick, and a wrong crop then fails before a big model is loaded.
  const img = await loadPicture(pictureUrl, 'The drawing');
  const [pw, ph] = [img.naturalWidth, img.naturalHeight];
  const crop = cropBox(opts.crop, opts.normalized, pw, ph);
  const k = Math.min(1, MOST_PIXELS / Math.max(crop.width, crop.height));
  const w = Math.max(1, Math.round(crop.width * k));
  const h = Math.max(1, Math.round(crop.height * k));
  const source = canvasOf(w, h);
  const sctx = source.getContext('2d', { willReadFrequently: true });
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(img, crop.left, crop.top, crop.width, crop.height, 0, 0, w, h);
  const [ux, uy] = opts.normalized ? [pw, ph] : [1, 1];
  const inCrop = (polygon) => polygon.map(([x, y]) => [((x * ux - crop.left) * w) / crop.width, ((y * uy - crop.top) * h) / crop.height]);
  const figure = extractFigure(sctx.getImageData(0, 0, w, h).data, w, h, {
    method: opts.backgroundFrom ?? 'auto',
    tolerance: opts.tolerance ?? 24,
    erase: (opts.erase ?? []).map(inCrop),
    add: (opts.add ?? []).map(inCrop),
    pieces: opts.pieces === 'all' ? 'all' : 'largest',
    holes,
  });
  const drawing = scaleToHeight(figure.mask, w, h, figure.box, H, !!opts.mirror);

  const seen = await modelSilhouette(entry, { view: opts.view ?? 'front', rows: H });
  const shot = await loadPicture(seen.url, 'The model');
  const canvas = canvasOf(seen.width, H);
  const cctx = canvas.getContext('2d', { willReadFrequently: true });
  cctx.drawImage(shot, 0, 0);
  const data = cctx.getImageData(0, 0, seen.width, H).data;
  const full = new Uint8Array(seen.width * H);
  for (let i = 0; i < full.length; i++) full[i] = data[i * 4 + 3] >= 128 ? 1 : 0;
  if (holes === 'fill') fillHoles(full, seen.width, H);
  const mbox = maskBox(full, seen.width, H);
  if (mbox.x1 <= mbox.x0) throw new Error('Nothing of the model can be seen from this view.');
  // Only the width is trimmed: rows stay fractions of the model's exact height.
  const model = scaleToHeight(full, seen.width, H, { x0: mbox.x0, x1: mbox.x1, y0: 0, y1: H }, H);

  const result = compareShapes(model, drawing, {
    align: opts.align === 'center' ? 'center' : 'overlap',
    minDifference: opts.minDifference ?? 0.01,
    count: opts.differences ?? 6,
    profile: opts.profile ?? 0,
  });
  const other = scaleToHeight(figure.mask, w, h, figure.box, H, !opts.mirror);
  const areaA = result.shared + result.onlyModel;
  const areaB = result.shared + result.onlyDrawing;
  const flipped = bestShift(model, other).shared;
  const flippedOverlap = flipped / (areaA + areaB - flipped);

  const sheet = drawSheet({
    model, drawing, shapes: { model: model.mask, drawing: drawing.mask }, result, labels: opts.labels !== false,
    picture: opts.showPicture ? pictureTile(img, crop, figure, w, h, H) : null,
  });
  const jpeg = opts.format === 'jpeg';

  const unit = seen.unit;
  const middle = seen.middle - mbox.x0;
  const tall = unit * H;
  const m = (n) => Math.round(n * 10000) / 10000;
  const frac = (n) => Math.round((n / H) * 10000) / 10000;
  const pct = (n) => Math.round((n / H) * 10000) / 100;
  /** Rows count from the top; heights from the lowest point. */
  const up = (row) => H - row;
  const bottom = seen.bottom;
  const warnings = [...figure.warnings];
  if (result.overlap < 0.5) warnings.push(`The two shapes share only ${Math.round(result.overlap * 100)}%, so they probably show different poses or views, or one has something the other lacks (a weapon, a cape). Check the picture before using the numbers.`);
  if (flippedOverlap > result.overlap + 0.02) warnings.push(`${opts.mirror ? 'Without' : 'With'} "mirror" the drawing fits better: ${Math.round(flippedOverlap * 1000) / 10}% instead of ${Math.round(result.overlap * 1000) / 10}%.`);
  const toPicture = (x, y) => [Math.round(crop.left + (x * crop.width) / w), Math.round(crop.top + (y * crop.height) / h)];
  const [bx0, by0] = toPicture(figure.box.x0, figure.box.y0);
  const [bx1, by1] = toPicture(figure.box.x1, figure.box.y1);
  return {
    dataUrl: jpeg ? sheet.toDataURL('image/jpeg', opts.quality ?? 0.92) : sheet.toDataURL('image/png'),
    width: sheet.width,
    sheetHeight: sheet.height,
    view: seen.view.name,
    overlap: Math.round(result.overlap * 10000) / 10000,
    areas: {
      onlyModelPercent: Math.round((result.onlyModel / areaA) * 1000) / 10,
      onlyDrawingPercent: Math.round((result.onlyDrawing / areaB) * 1000) / 10,
      modelToDrawing: Math.round((areaA / areaB) * 1000) / 1000,
    },
    height: { model: m(tall), pixels: H },
    widest: { model: { percent: pct(model.width), metres: m(model.width * unit) }, drawing: { percent: pct(drawing.width), metres: m(drawing.width * unit) } },
    shift: { align: opts.align === 'center' ? 'center' : 'overlap', percent: pct(result.shiftFromCentre), metres: m(result.shiftFromCentre * unit) },
    differences: result.differences.map((d) => ({
      side: d.side,
      wider: d.peak > 0 ? 'model' : 'drawing',
      percent: pct(d.peak),
      metres: m(d.peak * unit),
      at: { fraction: frac(up(d.row + 0.5)), metres: m(bottom + up(d.row + 0.5) * unit) },
      from: { fraction: frac(up(d.to)), metres: m(bottom + up(d.to) * unit) },
      to: { fraction: frac(up(d.from)), metres: m(bottom + up(d.from) * unit) },
      meanPercent: pct(d.mean),
      edges: { model: m((d.model - middle) * unit), drawing: m((d.drawing - middle) * unit) },
    })),
    ...(result.moreDifferences ? { moreDifferences: result.moreDifferences } : {}),
    ...(result.profile.length ? {
      profile: result.profile.map((r) => ({
        fraction: frac(up(r.row + 0.5)), modelWidthPercent: pct(r.model), drawingWidthPercent: pct(r.drawing),
        modelWidthMetres: m(r.model * unit), drawingWidthMetres: m(r.drawing * unit),
        modelSolidPercent: pct(r.modelSolid), drawingSolidPercent: pct(r.drawingSolid), overlap: Math.round(r.overlap * 1000) / 1000,
      })),
    } : {}),
    model: seen.summary,
    drawing: {
      picture: { width: pw, height: ph },
      ...(opts.crop ? { crop } : {}),
      figure: { left: bx0, top: by0, width: bx1 - bx0, height: by1 - by0 },
      mirrored: !!opts.mirror,
      foundBy: figure.method,
      ...(figure.background ? { background: figure.background } : {}),
      coversPercent: Math.round(figure.covers * 1000) / 10,
      pieces: figure.piecesFound,
      holes: { found: figure.holes, treatedAs: holes === 'keep' ? 'holes' : 'solid' },
      reliable: figure.warnings.length === 0,
    },
    ...(warnings.length ? { warnings } : {}),
  };
}
