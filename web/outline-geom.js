// Taking a figure out of a picture and comparing two solid outlines. Plain arrays in and out, without a page or
// WebGL, so it runs in Node tests too. A mask is one byte per pixel: 1 is figure, 0 is background.

/** Marks every pixel whose centre lies inside the polygon (even-odd rule). `points` is [[x, y], ...] in pixels. */
export function fillPolygon(mask, w, h, points, value) {
  const ys = points.map((p) => p[1]);
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(h - 1, Math.ceil(Math.max(...ys)));
  for (let y = y0; y <= y1; y++) {
    const cy = y + 0.5;
    const xs = [];
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[j];
      if ((ay > cy) !== (by > cy)) xs.push(ax + ((cy - ay) * (bx - ax)) / (by - ay));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil(xs[k] - 0.5));
      const to = Math.min(w, Math.ceil(xs[k + 1] - 0.5));
      if (to > from) mask.fill(value, y * w + from, y * w + to);
    }
  }
}

/** Connected areas of the pixels equal to `value`, with their size, box and whether they reach the picture's border. */
export function connectedAreas(mask, w, h, value = 1, diagonal = true) {
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  const areas = [];
  for (let start = 0; start < w * h; start++) {
    if (mask[start] !== value || labels[start]) continue;
    const id = areas.length + 1;
    const area = { id, size: 0, x0: w, y0: h, x1: 0, y1: 0, border: false };
    let top = 0;
    stack[top++] = start;
    labels[start] = id;
    while (top) {
      const i = stack[--top];
      const x = i % w;
      const y = (i - x) / w;
      area.size++;
      if (x < area.x0) area.x0 = x;
      if (x >= area.x1) area.x1 = x + 1;
      if (y < area.y0) area.y0 = y;
      if (y >= area.y1) area.y1 = y + 1;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) area.border = true;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || (!diagonal && dx && dy)) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const n = ny * w + nx;
          if (mask[n] === value && !labels[n]) {
            labels[n] = id;
            stack[top++] = n;
          }
        }
      }
    }
    areas.push(area);
  }
  return { labels, areas };
}

/** Solves a small square system by elimination; null when it has no single answer. */
function solve(m, v) {
  const n = v.length;
  const a = m.map((row, i) => [...row, v[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-9) return null;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k];
    }
  }
  return a.map((row, i) => row[n] / row[i]);
}

/**
 * The background's colour, read from the picture's border: the most common border colour, or a colour that changes
 * evenly across the picture when that explains clearly more of the border.
 */
function borderBackground(rgba, w, h, tolerance, erased) {
  const border = [];
  const add = (x, y) => { if (!erased[y * w + x]) border.push([x, y]); };
  for (let x = 0; x < w; x++) { add(x, 0); if (h > 1) add(x, h - 1); }
  for (let y = 1; y < h - 1; y++) { add(0, y); if (w > 1) add(w - 1, y); }
  if (!border.length) return null;
  const at = ([x, y], c) => rgba[(y * w + x) * 4 + c];
  const off = (p, color) => Math.max(...[0, 1, 2].map((c) => Math.abs(at(p, c) - color[c])));
  const bins = new Map();
  for (const p of border) {
    const key = (at(p, 0) >> 4) * 256 + (at(p, 1) >> 4) * 16 + (at(p, 2) >> 4);
    if (!bins.has(key)) bins.set(key, []);
    bins.get(key).push(p);
  }
  const mean = (list) => [0, 1, 2].map((c) => list.reduce((s, p) => s + at(p, c), 0) / list.length);
  let flat = mean([...bins.values()].reduce((a, b) => (b.length > a.length ? b : a)));
  // A colour that falls between two bins: once more over everything near it.
  const near = border.filter((p) => off(p, flat) <= Math.max(12, tolerance / 2));
  if (near.length) flat = mean(near);
  const flatShare = border.filter((p) => off(p, flat) <= tolerance).length / border.length;

  let plane = null;
  let planeShare = 0;
  if (flatShare < 0.98) {
    const colorAt = (k, [x, y]) => k.map((q) => q[0] + (q[1] * x) / w + (q[2] * y) / h);
    let used = border;
    for (let round = 0; round < 8; round++) {
      const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      const v = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (const p of used) {
        const b = [1, p[0] / w, p[1] / h];
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) m[i][j] += b[i] * b[j];
          for (let c = 0; c < 3; c++) v[c][i] += b[i] * at(p, c);
        }
      }
      const k = v.map((side) => solve(m, side));
      if (k.some((q) => !q)) break;
      plane = k;
      const offs = border.map((p) => off(p, colorAt(k, p)));
      // Leave out the worst-fitting quarter, so a figure standing on the border doesn't bend the fit.
      const cut = Math.max(tolerance / 2, [...offs].sort((a, b) => a - b)[Math.floor(offs.length * 0.75)]);
      used = border.filter((_, i) => offs[i] <= cut);
      planeShare = offs.filter((o) => o <= tolerance).length / border.length;
    }
  }
  if (plane && planeShare > flatShare + 0.05) {
    return {
      even: false, share: planeShare,
      colorAt: (x, y, c) => plane[c][0] + (plane[c][1] * x) / w + (plane[c][2] * y) / h,
      color: [0, 1, 2].map((c) => Math.round(plane[c][0] + plane[c][1] / 2 + plane[c][2] / 2)),
    };
  }
  return { even: true, share: flatShare, colorAt: (_x, _y, c) => flat[c], color: flat.map(Math.round) };
}

const percent = (n) => `${Math.round(n * 1000) / 10}%`;

/**
 * Takes the figure out of a picture. `rgba` is the (cropped) picture; `erase` and `add` are polygons in its pixels.
 * Alpha decides when the picture has any; otherwise the background is the area reached from the border that has the
 * border's colour. Returns the mask, its box, how it was found, and plain warnings when the result looks doubtful.
 */
export function extractFigure(rgba, w, h, { method = 'auto', tolerance = 24, erase = [], add = [], pieces = 'largest', holes = 'fill' } = {}) {
  const erased = new Uint8Array(w * h);
  for (const p of erase) fillPolygon(erased, w, h, p, 1);
  const added = new Uint8Array(w * h);
  for (const p of add) fillPolygon(added, w, h, p, 1);

  let clear = 0;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] < 128) clear++;
  const useAlpha = method === 'alpha' || (method === 'auto' && clear >= w * h * 0.01);
  if (useAlpha && !clear) throw new Error('The picture has no transparent background (background "alpha"). Use "color".');

  const mask = new Uint8Array(w * h);
  // 1 where an area closed in by the figure has the background's look, so it may be a hole.
  const backgroundLike = new Uint8Array(w * h);
  let background = null;
  if (useAlpha) {
    for (let i = 0; i < w * h; i++) mask[i] = rgba[i * 4 + 3] >= 128 ? 1 : 0;
    for (let i = 0; i < w * h; i++) backgroundLike[i] = mask[i] ? 0 : 1;
  } else {
    background = borderBackground(rgba, w, h, tolerance, erased);
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const p = i * 4;
        backgroundLike[i] = erased[i] || rgba[p + 3] < 128 || (background !== null
          && Math.abs(rgba[p] - background.colorAt(x, y, 0)) <= tolerance
          && Math.abs(rgba[p + 1] - background.colorAt(x, y, 1)) <= tolerance
          && Math.abs(rgba[p + 2] - background.colorAt(x, y, 2)) <= tolerance) ? 1 : 0;
      }
    }
    const { labels, areas } = connectedAreas(backgroundLike, w, h, 1, false);
    for (let i = 0; i < w * h; i++) mask[i] = labels[i] && areas[labels[i] - 1].border ? 0 : 1;
  }
  for (let i = 0; i < w * h; i++) {
    if (erased[i]) mask[i] = 0;
    else if (added[i]) { mask[i] = 1; backgroundLike[i] = 0; }
  }

  const found = connectedAreas(mask, w, h, 1, true);
  const bySize = [...found.areas].sort((a, b) => b.size - a.size);
  const biggest = bySize[0];
  if (!biggest) {
    throw new Error(useAlpha
      ? 'No figure found: every pixel of the picture is transparent or erased.'
      : 'No figure found: the whole picture has the background\'s colour. Lower "tolerance", or check "crop" and "erase".');
  }
  const kept = pieces === 'all' ? bySize.filter((a) => a.size >= biggest.size * 0.01) : [biggest];
  const keep = new Set(kept.map((a) => a.id));
  for (let i = 0; i < w * h; i++) if (mask[i] && !keep.has(found.labels[i])) mask[i] = 0;
  const figure = kept.reduce((s, a) => s + a.size, 0);

  // Closed-in areas: background the flood could not reach (or, with alpha, transparent areas inside the figure).
  // Tiny ones are light spots on the figure rather than gaps between its limbs.
  const minHole = Math.max(4, figure * 0.001);
  const enclosed = new Uint8Array(w * h);
  const outside = connectedAreas(mask, w, h, 0, false);
  for (let i = 0; i < w * h; i++) enclosed[i] = !mask[i] && !outside.areas[outside.labels[i] - 1].border ? 1 : 0;
  for (let i = 0; i < w * h; i++) if (enclosed[i]) mask[i] = 1;
  const candidate = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) candidate[i] = mask[i] && backgroundLike[i] ? 1 : 0;
  const gaps = connectedAreas(candidate, w, h, 1, false);
  const open = new Set(gaps.areas.filter((a) => a.size >= minHole).map((a) => a.id));
  if (holes === 'keep') for (let i = 0; i < w * h; i++) if (open.has(gaps.labels[i])) mask[i] = 0;

  const box = maskBox(mask, w, h);
  const covers = countMask(mask) / (w * h);
  const warnings = [];
  const touch = [];
  const run = (from, step, count) => { let n = 0; for (let k = 0; k < count; k++) n += mask[from + k * step]; return n >= 2; };
  if (run(0, w, h)) touch.push('left');
  if (run(w - 1, w, h)) touch.push('right');
  if (run(0, 1, w)) touch.push('top');
  if (run((h - 1) * w, 1, w)) touch.push('bottom');
  // A transparent picture trimmed to its figure touches all four edges, and nothing is cut off.
  if (touch.length && !(useAlpha && touch.length === 4)) warnings.push(`The figure touches the ${touch.join(', ')} edge of the picture or crop, so it may be cut off or joined to something else there; its height and widths may be wrong.`);
  if (covers < 0.02) warnings.push(`The figure covers only ${percent(covers)} of the picture; this may be a mark or a letter instead. Crop closer to it.`);
  if (!useAlpha && covers > 0.85) warnings.push(`The figure covers ${percent(covers)} of the picture, so the background was probably not recognised. Try another "tolerance" or crop to a part with an even background.`);
  if (background && background.share < 0.9) warnings.push(`Only ${percent(background.share)} of the picture's border has the background's colour, so parts of the background may have been taken for figure. Crop to an even background, erase the rest, or raise "tolerance".`);
  const others = bySize.filter((a) => a !== biggest && a.size >= biggest.size * 0.1);
  if (others.length) {
    warnings.push(pieces === 'all'
      ? `${others.length + 1} separate big shapes are all counted as the figure.`
      : `${others.length} other big shape${others.length > 1 ? 's were' : ' was'} left out (the next is ${percent(others[0].size / biggest.size)} of the size of the one used). Crop to the figure you mean, or use pieces "all" when they belong together.`);
  }
  if (box.y1 - box.y0 < 150) warnings.push(`The figure is only ${box.y1 - box.y0} pixels tall in the picture, so differences below ${percent(1.5 / (box.y1 - box.y0))} of the height mean nothing.`);
  return {
    mask,
    box,
    method: useAlpha ? 'alpha' : 'color',
    background: background ? { color: `#${background.color.map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, '0')).join('')}`, even: background.even, borderShare: Math.round(background.share * 1000) / 1000 } : null,
    covers,
    piecesFound: found.areas.filter((a) => a.size >= biggest.size * 0.01).length,
    holes: open.size,
    warnings,
  };
}

/** Fills the areas a mask closes in. */
export function fillHoles(mask, w, h) {
  const { labels, areas } = connectedAreas(mask, w, h, 0, false);
  for (let i = 0; i < w * h; i++) if (!mask[i] && !areas[labels[i] - 1].border) mask[i] = 1;
  return mask;
}

export function countMask(mask) {
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n;
}

/** Box of the figure as { x0, y0, x1, y1 }, the far edges not included. */
export function maskBox(mask, w, h) {
  const box = { x0: w, y0: h, x1: 0, y1: 0 };
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i++) {
      if (!mask[i]) continue;
      if (x < box.x0) box.x0 = x;
      if (x >= box.x1) box.x1 = x + 1;
      if (y < box.y0) box.y0 = y;
      if (y >= box.y1) box.y1 = y + 1;
    }
  }
  return box;
}

/** Cuts out `box` and scales it to `height` rows; a new pixel is figure when at least half of its area was. */
export function scaleToHeight(mask, w, h, box, height, mirror = false) {
  const bw = box.x1 - box.x0;
  const bh = box.y1 - box.y0;
  const scale = height / bh;
  const width = Math.max(1, Math.ceil(bw * scale - 1e-9));
  const sum = new Float64Array((bw + 1) * (bh + 1));
  for (let y = 0; y < bh; y++) {
    let row = 0;
    for (let x = 0; x < bw; x++) {
      row += mask[(box.y0 + y) * w + box.x0 + (mirror ? bw - 1 - x : x)];
      sum[(y + 1) * (bw + 1) + x + 1] = sum[y * (bw + 1) + x + 1] + row;
    }
  }
  /** Figure area left of u and above v. Interpolating the running sum gives it exactly, also inside a pixel. */
  const area = (u, v) => {
    const x = Math.min(bw - 1, Math.floor(u));
    const y = Math.min(bh - 1, Math.floor(v));
    const fx = u - x;
    const fy = v - y;
    const at = (yy, xx) => sum[yy * (bw + 1) + xx];
    return (at(y, x) * (1 - fx) + at(y, x + 1) * fx) * (1 - fy) + (at(y + 1, x) * (1 - fx) + at(y + 1, x + 1) * fx) * fy;
  };
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const v0 = y / scale;
    const v1 = Math.min(bh, (y + 1) / scale);
    for (let x = 0; x < width; x++) {
      const u0 = x / scale;
      const u1 = (x + 1) / scale;
      const inside = area(Math.min(bw, u1), v1) - area(u0, v1) - area(Math.min(bw, u1), v0) + area(u0, v0);
      if (inside * 2 >= (u1 - u0) * (v1 - v0) - 1e-9) out[y * width + x] = 1;
    }
  }
  return { mask: out, width, height };
}

const runsOf = (mask, w, y) => {
  const runs = [];
  for (let x = 0, i = y * w; x < w; x++) {
    if (!mask[i + x]) continue;
    const from = x;
    while (x < w && mask[i + x]) x++;
    runs.push([from, x]);
  }
  return runs;
};

/**
 * The sideways move of `b` (same height as `a`) that makes the two shapes share the most area, and that area.
 * Every possible move is covered: two runs of pixels share a trapezoid-shaped amount as one slides over the other,
 * so its corners are summed up and added twice. Equally good moves next to each other give their middle.
 */
export function bestShift(a, b) {
  const base = b.width;
  const bend = new Float64Array(a.width + b.width + 3);
  for (let y = 0; y < a.height; y++) {
    const ra = runsOf(a.mask, a.width, y);
    const rb = runsOf(b.mask, b.width, y);
    for (const [a0, a1] of ra) {
      for (const [b0, b1] of rb) {
        bend[a0 - b1 + base]++;
        bend[a0 - b0 + base]--;
        bend[a1 - b1 + base]--;
        bend[a1 - b0 + base]++;
      }
    }
  }
  let slope = 0;
  let shared = 0;
  const areas = new Float64Array(bend.length);
  for (let i = 0; i < bend.length; i++) {
    areas[i] = shared;
    slope += bend[i];
    shared += slope;
  }
  const best = areas.reduce((m, v) => Math.max(m, v), 0);
  const centred = (a.width - b.width) / 2 + base;
  let pick = null;
  for (let i = 0; i < areas.length; i++) {
    if (areas[i] !== best) continue;
    let j = i;
    while (j + 1 < areas.length && areas[j + 1] === best) j++;
    const middle = Math.round((i + j) / 2);
    if (pick === null || Math.abs(middle - centred) < Math.abs(pick - centred)) pick = middle;
    i = j;
  }
  return { shift: pick - base, shared: best };
}

/** Pixels both shapes have when `b` is moved sideways by `shift`, per row. */
function sharedPerRow(a, b, shift) {
  const rows = new Float64Array(a.height);
  for (let y = 0; y < a.height; y++) {
    for (const [a0, a1] of runsOf(a.mask, a.width, y)) {
      for (const [b0, b1] of runsOf(b.mask, b.width, y)) rows[y] += Math.max(0, Math.min(a1, b1 + shift) - Math.max(a0, b0 + shift));
    }
  }
  return rows;
}

/** Outermost edges per row, moved by `shift`; NaN where the row is empty. */
function edges(shape, shift) {
  const left = new Float64Array(shape.height).fill(NaN);
  const right = new Float64Array(shape.height).fill(NaN);
  const filled = new Float64Array(shape.height);
  for (let y = 0; y < shape.height; y++) {
    const runs = runsOf(shape.mask, shape.width, y);
    if (!runs.length) continue;
    left[y] = runs[0][0] + shift;
    right[y] = runs.at(-1)[1] + shift;
    for (const r of runs) filled[y] += r[1] - r[0];
  }
  return { left, right, filled };
}

/** Running median, so a ledge that sits a few rows higher in one shape doesn't count as a wide difference. */
function median(values, reach) {
  return values.map((_, i) => {
    const near = [];
    for (let k = Math.max(0, i - reach); k <= Math.min(values.length - 1, i + reach); k++) near.push(values[k]);
    near.sort((x, y) => x - y);
    return near[near.length >> 1];
  });
}

/**
 * The biggest stretches where `diff` stands out: each with its peak row and the rows of at least half that. What is
 * left beside a stretch counts as one of its own only when it is at least `least` rows tall; a shorter piece is the
 * slope of the same bump.
 */
function stretches(diff, limit, least) {
  const free = new Uint8Array(diff.length).fill(1);
  const out = [];
  for (;;) {
    let peak = -1;
    for (let y = 0; y < diff.length; y++) if (free[y] && Math.abs(diff[y]) >= limit && (peak < 0 || Math.abs(diff[y]) > Math.abs(diff[peak]))) peak = y;
    if (peak < 0) return out;
    const top = diff[peak];
    const part = (y) => free[y] && diff[y] * Math.sign(top) >= Math.abs(top) / 2;
    let up = peak;
    let down = peak;
    while (part(up - 1)) up--;
    while (part(down + 1)) down++;
    free.fill(0, up, down + 1);
    const beside = out.some((o) => Math.sign(o.peak) === Math.sign(top) && (o.to === up || o.from === down + 1));
    if (beside && down + 1 - up < least) continue;
    // In the middle of the rows that share the peak value.
    let a = peak;
    let b = peak;
    while (a > up && diff[a - 1] === top) a--;
    while (b < down && diff[b + 1] === top) b++;
    let mean = 0;
    for (let y = up; y <= down; y++) mean += diff[y];
    out.push({ row: (a + b) >> 1, from: up, to: down + 1, peak: top, mean: mean / (down + 1 - up) });
  }
}

/**
 * Compares a model's shape `a` with a drawing's shape `b`; both have the same number of rows. Lengths come back in
 * pixels of that grid (rows / height = fraction of the figure's height). A positive difference means the model
 * reaches further out on that side.
 */
export function compareShapes(a, b, { align = 'overlap', minDifference = 0.01, count = 6, profile = 0 } = {}) {
  const H = a.height;
  const centred = Math.round((a.width - b.width) / 2);
  const best = align === 'center' ? { shift: centred } : bestShift(a, b);
  const { shift } = best;
  const rows = sharedPerRow(a, b, shift);
  const shared = rows.reduce((s, v) => s + v, 0);
  const areaA = countMask(a.mask);
  const areaB = countMask(b.mask);
  const ea = edges(a, 0);
  const eb = edges(b, shift);
  const window = Math.max(1, Math.round(H * 0.01));
  const clean = (v) => (Number.isFinite(v) ? v : 0);
  const sides = {
    left: median(Array.from(ea.left, (v, y) => clean(eb.left[y] - v)), window),
    right: median(Array.from(ea.right, (v, y) => clean(v - eb.right[y])), window),
  };
  const differences = Object.entries(sides)
    .flatMap(([side, diff]) => stretches(diff, Math.max(1, minDifference * H), H * 0.03).map((s) => ({
      side, ...s,
      model: side === 'left' ? ea.left[s.row] : ea.right[s.row],
      drawing: side === 'left' ? eb.left[s.row] : eb.right[s.row],
    })))
    .sort((x, y) => Math.abs(y.peak) - Math.abs(x.peak));
  const table = [];
  for (let i = 0; i < profile; i++) {
    const from = Math.floor((i * H) / profile);
    const to = Math.max(from + 1, Math.floor(((i + 1) * H) / profile));
    const mid = Math.min(H - 1, (from + to) >> 1);
    let inBoth = 0;
    let inAny = 0;
    for (let y = from; y < to; y++) {
      inBoth += rows[y];
      inAny += ea.filled[y] + eb.filled[y] - rows[y];
    }
    table.push({
      row: mid, from, to, model: clean(ea.right[mid] - ea.left[mid]), drawing: clean(eb.right[mid] - eb.left[mid]),
      modelSolid: ea.filled[mid], drawingSolid: eb.filled[mid], overlap: inAny ? inBoth / inAny : 1,
    });
  }
  return {
    overlap: shared / (areaA + areaB - shared),
    shared, onlyModel: areaA - shared, onlyDrawing: areaB - shared,
    shift, shiftFromCentre: shift - (a.width - b.width) / 2,
    differences: differences.slice(0, count),
    moreDifferences: Math.max(0, differences.length - count),
    profile: table,
  };
}
