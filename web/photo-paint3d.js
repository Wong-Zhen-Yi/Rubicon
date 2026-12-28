// Paint 3D Engine for Rubicon Photo Studio — zero-bundler browser ES module.
// Provides:
//   - All 10 Paint 3D brushes + flood fill + eyedropper + finishes
//   - 20 interactive 2D shapes
//   - Full Three.js 3D scene overlay (3D primitives, 3D Doodles [Tube / Soft Edge / Sharp Edge],
//     Paint 3D starter 3D models [Man, Woman, Dog, Cat, Fish], 3D Text, Stickers & Procedural Textures,
//     360° interactive Lighting Wheel, 3D View orbit, and .GLB export)
//   - Magic Select subject cutout with background auto-fill + Rect/Lasso selection & Make 3D / Make Sticker
import * as THREE from './vendor/three.js';

export const PAINT3D_BRUSHES = [
  { id: 'ballpoint', label: 'Ballpoint Pen', defaultSize: 5 },
  { id: 'highlighter', label: 'Highlighter', defaultSize: 24 },
  { id: 'marker', label: 'Marker', defaultSize: 12 },
  { id: 'calligraphy', label: 'Calligraphy Pen', defaultSize: 16 },
  { id: 'oil', label: 'Oil Brush', defaultSize: 22 },
  { id: 'watercolor', label: 'Watercolor', defaultSize: 28 },
  { id: 'pixel', label: 'Pixel Pen', defaultSize: 8 },
  { id: 'pencil', label: 'Pencil', defaultSize: 4 },
  { id: 'eraser', label: 'Eraser', defaultSize: 24 },
  { id: 'crayon', label: 'Crayon', defaultSize: 18 },
  { id: 'spray', label: 'Spray Can', defaultSize: 34 },
  { id: 'fill', label: 'Fill Bucket', defaultSize: 1 },
];

export const PAINT3D_FINISHES = [
  { id: 'matte', label: 'Matte', roughness: 0.88, metalness: 0.02 },
  { id: 'gloss', label: 'Gloss', roughness: 0.16, metalness: 0.05 },
  { id: 'dull_metal', label: 'Dull Metal', roughness: 0.45, metalness: 0.82 },
  { id: 'polished_metal', label: 'Polished Metal', roughness: 0.1, metalness: 0.96 },
];

export const PAINT3D_2D_SHAPES = [
  ['line', 'Line'],
  ['curve', 'Curve'],
  ['rect', 'Rectangle'],
  ['roundRect', 'Rounded Box'],
  ['circle', 'Circle'],
  ['triangle', 'Triangle'],
  ['rightTriangle', 'Right Tri'],
  ['diamond', 'Diamond'],
  ['pentagon', 'Pentagon'],
  ['hexagon', 'Hexagon'],
  ['star4', '4-Pt Star'],
  ['star5', '5-Pt Star'],
  ['star6', '6-Pt Star'],
  ['arrowRight', 'Arrow →'],
  ['arrowLeft', 'Arrow ←'],
  ['arrowUp', 'Arrow ↑'],
  ['arrowDown', 'Arrow ↓'],
  ['callout', 'Speech'],
  ['lightning', 'Lightning'],
  ['heart', 'Heart'],
];

export const PAINT3D_3D_PRIMITIVES = [
  ['cube', 'Cube'],
  ['sphere', 'Sphere'],
  ['hemisphere', 'Hemisphere'],
  ['cone', 'Cone'],
  ['cylinder', 'Cylinder'],
  ['torus', 'Tube / Donut'],
  ['capsule', 'Capsule'],
  ['pyramid', 'Pyramid'],
  ['roundedBlock', 'Soft Edge Cube'],
];

export const PAINT3D_3D_MODELS = [
  ['man', 'Man'],
  ['woman', 'Woman'],
  ['dog', 'Dog'],
  ['cat', 'Cat'],
  ['fish', 'Fish'],
];

export const PAINT3D_3D_DOODLES = [
  ['tube', 'Tube Brush'],
  ['softDoodle', 'Soft Edge'],
  ['sharpDoodle', 'Sharp Edge'],
];

export const PAINT3D_STICKERS = [
  { id: 'star', label: 'Star', emoji: '⭐' },
  { id: 'heart', label: 'Heart', emoji: '❤️' },
  { id: 'rainbow', label: 'Rainbow', emoji: '🌈' },
  { id: 'sun', label: 'Sun', emoji: '☀️' },
  { id: 'moon', label: 'Moon', emoji: '🌙' },
  { id: 'lightning', label: 'Bolt', emoji: '⚡' },
  { id: 'fire', label: 'Fire', emoji: '🔥' },
  { id: 'crown', label: 'Crown', emoji: '👑' },
  { id: 'glasses', label: 'Shades', emoji: '🕶️' },
  { id: 'smile', label: 'Smile', emoji: '😊' },
  { id: 'wink', label: 'Wink', emoji: '😉' },
  { id: 'eyes', label: 'Eyes', emoji: '👀' },
  { id: 'paw', label: 'Paw', emoji: '🐾' },
  { id: 'sparkle', label: 'Sparkles', emoji: '✨' },
  { id: 'ribbon', label: 'Ribbon', emoji: '🎀' },
  { id: 'leaf', label: 'Leaf', emoji: '🌿' },
  { id: 'rocket', label: 'Rocket', emoji: '🚀' },
  { id: 'bubble', label: 'Speech', emoji: '💬' },
];

export const PAINT3D_TEXTURES = [
  { id: 'none', label: 'Solid Color' },
  { id: 'wood', label: 'Wood Grain' },
  { id: 'stone', label: 'Stone' },
  { id: 'brick', label: 'Brick' },
  { id: 'marble', label: 'Marble' },
  { id: 'metal', label: 'Brushed Metal' },
  { id: 'grass', label: 'Grass' },
  { id: 'water', label: 'Water Ripples' },
  { id: 'fabric', label: 'Woven Fabric' },
  { id: 'polka', label: 'Polka Dots' },
  { id: 'checker', label: 'Checkerboard' },
];

export const PAINT3D_EFFECTS = [
  { id: 'none', label: 'Original', filter: 'none', lightColor: '#ffffff', ambient: 0.62, intensity: 1.05 },
  { id: 'mist', label: 'Mist', filter: 'brightness(1.06) contrast(0.92) saturate(0.82)', lightColor: '#e8f1ff', ambient: 0.78, intensity: 0.9 },
  { id: 'nightfall', label: 'Nightfall', filter: 'brightness(0.84) contrast(1.16) saturate(0.85) hue-rotate(-14deg)', lightColor: '#8cb3ff', ambient: 0.42, intensity: 1.1 },
  { id: 'lightbulb', label: 'Lightbulb', filter: 'sepia(0.24) brightness(1.06) saturate(1.14)', lightColor: '#ffe0a3', ambient: 0.58, intensity: 1.25 },
  { id: 'rose', label: 'Rose', filter: 'sepia(0.18) hue-rotate(-28deg) saturate(1.25)', lightColor: '#ffb5cb', ambient: 0.65, intensity: 1.05 },
  { id: 'sunset', label: 'Sunset', filter: 'sepia(0.32) contrast(1.1) saturate(1.32)', lightColor: '#ff9c63', ambient: 0.55, intensity: 1.3 },
  { id: 'taffy', label: 'Taffy', filter: 'brightness(1.08) saturate(1.38) hue-rotate(-12deg)', lightColor: '#ffd1f2', ambient: 0.72, intensity: 1.0 },
  { id: 'lilac', label: 'Lilac', filter: 'hue-rotate(24deg) saturate(1.12) brightness(1.04)', lightColor: '#d9b8ff', ambient: 0.68, intensity: 1.0 },
  { id: 'seafoam', label: 'Seafoam', filter: 'hue-rotate(-36deg) saturate(1.08) brightness(1.05)', lightColor: '#b5fff0', ambient: 0.7, intensity: 1.0 },
  { id: 'mint', label: 'Mint', filter: 'hue-rotate(-52deg) saturate(1.18) brightness(1.04)', lightColor: '#a8ffd6', ambient: 0.7, intensity: 1.0 },
  { id: 'cinematic', label: 'Cinematic', filter: 'contrast(1.14) saturate(0.92)', lightColor: '#ffe9d1', ambient: 0.52, intensity: 1.2 },
  { id: 'vivid', label: 'Vivid', filter: 'contrast(1.14) saturate(1.38)', lightColor: '#ffffff', ambient: 0.64, intensity: 1.2 },
  { id: 'bw', label: 'B&W', filter: 'grayscale(1) contrast(1.14)', lightColor: '#ffffff', ambient: 0.6, intensity: 1.1 },
  { id: 'dramatic', label: 'Dramatic', filter: 'contrast(1.3) saturate(0.82) brightness(0.95)', lightColor: '#ffd4a6', ambient: 0.36, intensity: 1.4 },
  { id: 'vintage', label: 'Vintage', filter: 'sepia(0.28) contrast(0.95) saturate(0.82)', lightColor: '#ffe6c2', ambient: 0.66, intensity: 0.95 },
  { id: 'sepia', label: 'Sepia', filter: 'sepia(0.9)', lightColor: '#ffdfb3', ambient: 0.62, intensity: 1.0 },
];

export const PAINT3D_SWATCHES = [
  '#ffffff', '#d9d9d9', '#8c8c8c', '#404040', '#111111',
  '#e81123', '#ff8c00', '#fff100', '#107c10', '#00bcf2',
  '#0063b1', '#881798', '#ff69b4', '#f2b544', '#7de2bc',
  '#8b4513', '#ffd8b1', '#a3e4d7', '#c39bd3', '#2c3e50',
];

function hexToRgba(hex, alpha = 255) {
  const clean = String(hex || '#000000').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha];
}

// ============================================================================
// Procedural Textures & Stickers (Zero external files required)
// ============================================================================

const textureCache = new Map();

export function createProceduralTextureCanvas(kind, baseHex = '#ffffff') {
  const key = `${kind}:${baseHex}`;
  if (textureCache.has(key)) return textureCache.get(key);
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 256, 256);

  if (kind === 'wood') {
    ctx.fillStyle = '#9c6639';
    ctx.fillRect(0, 0, 256, 256);
    for (let y = 0; y < 256; y += 3) {
      ctx.strokeStyle = y % 9 === 0 ? 'rgba(62,34,14,0.45)' : 'rgba(130,82,42,0.35)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = 0; x <= 256; x += 16) {
        ctx.lineTo(x, y + Math.sin(x * 0.04 + y * 0.08) * 3);
      }
      ctx.stroke();
    }
  } else if (kind === 'stone') {
    ctx.fillStyle = '#8b8f94';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 900; i++) {
      const x = (i * 73) % 256;
      const y = (i * 137) % 256;
      const v = 90 + ((i * 29) % 90);
      ctx.fillStyle = `rgba(${v},${v},${v},0.4)`;
      ctx.fillRect(x, y, 4 + (i % 5), 4 + (i % 4));
    }
  } else if (kind === 'brick') {
    ctx.fillStyle = '#c8c0b4';
    ctx.fillRect(0, 0, 256, 256);
    for (let row = 0; row < 8; row++) {
      const offset = (row % 2) * 32;
      for (let col = -1; col < 5; col++) {
        ctx.fillStyle = (row + col) % 2 === 0 ? '#a84232' : '#963829';
        ctx.fillRect(col * 64 + offset + 3, row * 32 + 3, 58, 26);
      }
    }
  } else if (kind === 'marble') {
    ctx.fillStyle = '#f2f0ec';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 12; i++) {
      ctx.strokeStyle = 'rgba(130,138,150,0.28)';
      ctx.lineWidth = 1.5 + (i % 3);
      ctx.beginPath();
      ctx.moveTo(0, (i * 27) % 256);
      for (let x = 0; x <= 256; x += 16) {
        ctx.lineTo(x, ((i * 27 + x * 0.6 + Math.sin(x * 0.05 + i) * 18) % 256));
      }
      ctx.stroke();
    }
  } else if (kind === 'metal') {
    const g = ctx.createLinearGradient(0, 0, 256, 256);
    g.addColorStop(0, '#9aa3ad');
    g.addColorStop(0.5, '#d5dce3');
    g.addColorStop(1, '#7f8994');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    for (let y = 0; y < 256; y += 2) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(256, y);
      ctx.stroke();
    }
  } else if (kind === 'grass') {
    ctx.fillStyle = '#4c9438';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 650; i++) {
      const x = (i * 59) % 256;
      const y = (i * 113) % 256;
      ctx.strokeStyle = i % 2 === 0 ? '#6ab84d' : '#357326';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + ((i % 5) - 2), y - 8 - (i % 6));
      ctx.stroke();
    }
  } else if (kind === 'water') {
    const g = ctx.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, '#2e8bc0');
    g.addColorStop(1, '#145da0');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = 'rgba(200,240,255,0.35)';
    ctx.lineWidth = 2;
    for (let y = 12; y < 256; y += 22) {
      ctx.beginPath();
      for (let x = 0; x <= 256; x += 16) {
        ctx.lineTo(x, y + Math.sin(x * 0.08 + y) * 5);
      }
      ctx.stroke();
    }
  } else if (kind === 'fabric') {
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = 'rgba(0,0,0,0.12)';
    for (let y = 0; y < 256; y += 8) ctx.fillRect(0, y, 256, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    for (let x = 0; x < 256; x += 8) ctx.fillRect(x, 0, 2, 256);
  } else if (kind === 'polka') {
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = 'rgba(255,255,255,0.65)';
    for (let y = 16; y < 256; y += 32) {
      for (let x = 16; x < 256; x += 32) {
        ctx.beginPath();
        ctx.arc(x + ((y / 32) % 2) * 16, y, 7, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (kind === 'checker') {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        ctx.fillStyle = (x + y) % 2 === 0 ? baseHex : '#202636';
        ctx.fillRect(x * 32, y * 32, 32, 32);
      }
    }
  }

  textureCache.set(key, c);
  return c;
}

export function createStickerCanvas(sticker) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 256, 256);
  if (sticker.image) {
    const scale = Math.min(240 / sticker.image.width, 240 / sticker.image.height);
    const w = sticker.image.width * scale;
    const h = sticker.image.height * scale;
    ctx.drawImage(sticker.image, (256 - w) / 2, (256 - h) / 2, w, h);
    return c;
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '180px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
  ctx.fillText(sticker.emoji || '⭐', 128, 138);
  return c;
}

// ============================================================================
// 2D Brush & Shape Drawing Helpers
// ============================================================================

export function paintBrushSegment(ctx, brushId, from, to, opts) {
  const size = Math.max(1, opts.size || 12);
  const opacity = Math.max(0.02, Math.min(1, (opts.opacity ?? 100) / 100));
  const color = opts.color || '#f2b544';
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(1, Math.ceil(dist / Math.max(1, size * 0.22)));

  ctx.save();
  if (brushId === 'eraser') {
    ctx.globalCompositeOperation = opts.transparentCanvas ? 'destination-out' : 'source-over';
    ctx.strokeStyle = opts.transparentCanvas ? 'rgba(0,0,0,1)' : '#ffffff';
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  ctx.globalAlpha = opacity;
  ctx.fillStyle = color;
  ctx.strokeStyle = color;

  if (brushId === 'ballpoint') {
    ctx.lineWidth = Math.max(1, size * 0.7);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  } else if (brushId === 'highlighter') {
    ctx.globalAlpha = Math.min(opacity, 0.34);
    ctx.globalCompositeOperation = 'multiply';
    ctx.lineWidth = size;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  } else if (brushId === 'marker') {
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  } else if (brushId === 'calligraphy') {
    const angle = -Math.PI / 4;
    const dx = Math.cos(angle) * (size * 0.6);
    const dy = Math.sin(angle) * (size * 0.6);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      ctx.lineWidth = Math.max(1.5, size * 0.22);
      ctx.beginPath();
      ctx.moveTo(x - dx, y - dy);
      ctx.lineTo(x + dx, y + dy);
      ctx.stroke();
    }
  } else if (brushId === 'oil') {
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      const bristles = 6;
      for (let b = 0; b < bristles; b++) {
        const off = ((b / (bristles - 1)) - 0.5) * size * 0.7;
        ctx.globalAlpha = opacity * (b % 2 === 0 ? 0.55 : 0.35);
        ctx.beginPath();
        ctx.arc(x + off * 0.6, y + off * 0.4, Math.max(1.5, size * 0.28), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (brushId === 'watercolor') {
    ctx.shadowColor = color;
    ctx.shadowBlur = size * 0.45;
    ctx.globalAlpha = opacity * 0.16;
    ctx.lineWidth = size * 1.15;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
  } else if (brushId === 'pixel') {
    const cell = Math.max(1, Math.round(size));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = Math.floor((from.x + (to.x - from.x) * t) / cell) * cell;
      const y = Math.floor((from.y + (to.y - from.y) * t) / cell) * cell;
      ctx.fillRect(x, y, cell, cell);
    }
  } else if (brushId === 'pencil') {
    ctx.globalAlpha = opacity * 0.55;
    for (let i = 0; i <= steps * 2; i++) {
      const t = i / (steps * 2);
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      for (let g = 0; g < 3; g++) {
        const jx = (Math.random() - 0.5) * size * 0.7;
        const jy = (Math.random() - 0.5) * size * 0.7;
        ctx.fillRect(x + jx, y + jy, Math.max(1, size * 0.35), Math.max(1, size * 0.35));
      }
    }
  } else if (brushId === 'crayon') {
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = from.x + (to.x - from.x) * t;
      const y = from.y + (to.y - from.y) * t;
      const grains = Math.max(8, Math.round(size * 1.4));
      for (let g = 0; g < grains; g++) {
        const rx = (Math.random() - 0.5) * size;
        const ry = (Math.random() - 0.5) * size;
        if (rx * rx + ry * ry > (size * 0.52) ** 2) continue;
        ctx.globalAlpha = opacity * (0.28 + Math.random() * 0.45);
        ctx.fillRect(x + rx, y + ry, 2, 2);
      }
    }
  } else if (brushId === 'spray') {
    const dots = Math.max(14, Math.round(size * 1.5));
    const rad = size * 0.85;
    for (let i = 0; i < dots; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.random() * Math.random() * rad;
      ctx.globalAlpha = opacity * (0.2 + Math.random() * 0.5);
      ctx.fillRect(to.x + Math.cos(a) * r, to.y + Math.sin(a) * r, 1.8, 1.8);
    }
  }

  ctx.restore();
}

export function floodFillCanvas(ctx, startX, startY, fillHex, tolerance = 28) {
  const w = ctx.canvas.width;
  const h = ctx.canvas.height;
  const sx = Math.floor(startX);
  const sy = Math.floor(startY);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return false;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const [fr, fg, fb, fa] = hexToRgba(fillHex, 255);
  const idx0 = (sy * w + sx) * 4;
  const tr = d[idx0];
  const tg = d[idx0 + 1];
  const tb = d[idx0 + 2];
  const ta = d[idx0 + 3];
  if (Math.abs(tr - fr) <= 2 && Math.abs(tg - fg) <= 2 && Math.abs(tb - fb) <= 2 && Math.abs(ta - fa) <= 2) {
    return false;
  }

  const visited = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;
  stack[sp++] = sy * w + sx;
  visited[sy * w + sx] = 1;

  const match = (pos) => {
    const i = pos * 4;
    return Math.abs(d[i] - tr) <= tolerance
      && Math.abs(d[i + 1] - tg) <= tolerance
      && Math.abs(d[i + 2] - tb) <= tolerance
      && Math.abs(d[i + 3] - ta) <= tolerance;
  };

  while (sp > 0) {
    const pos = stack[--sp];
    const i = pos * 4;
    d[i] = fr;
    d[i + 1] = fg;
    d[i + 2] = fb;
    d[i + 3] = fa;
    const x = pos % w;
    const y = (pos - x) / w;
    const neighbors = [];
    if (x > 0) neighbors.push(pos - 1);
    if (x + 1 < w) neighbors.push(pos + 1);
    if (y > 0) neighbors.push(pos - w);
    if (y + 1 < h) neighbors.push(pos + w);
    for (const n of neighbors) {
      if (!visited[n] && match(n)) {
        visited[n] = 1;
        stack[sp++] = n;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return true;
}

export function draw2DShape(ctx, shapeType, x0, y0, x1, y1, opts) {
  const x = Math.min(x0, x1);
  const y = Math.min(y0, y1);
  const w = Math.max(2, Math.abs(x1 - x0));
  const h = Math.max(2, Math.abs(y1 - y0));
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rx = w / 2;
  const ry = h / 2;

  ctx.save();
  ctx.globalAlpha = Math.max(0.05, Math.min(1, (opts.opacity ?? 100) / 100));
  ctx.lineWidth = Math.max(1, opts.strokeWidth ?? 4);
  ctx.strokeStyle = opts.strokeColor || '#ffffff';
  ctx.fillStyle = opts.fillColor || '#f2b544';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const polygon = (sides, rot = -Math.PI / 2) => {
    ctx.beginPath();
    for (let i = 0; i < sides; i++) {
      const a = rot + (i * Math.PI * 2) / sides;
      const px = cx + Math.cos(a) * rx;
      const py = cy + Math.sin(a) * ry;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  };

  const star = (points) => {
    ctx.beginPath();
    for (let i = 0; i < points * 2; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / points;
      const r = i % 2 === 0 ? 1 : 0.44;
      const px = cx + Math.cos(a) * rx * r;
      const py = cy + Math.sin(a) * ry * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  };

  let isOpen = false;
  if (shapeType === 'line') {
    isOpen = true;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
  } else if (shapeType === 'curve') {
    isOpen = true;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo(x0 + (x1 - x0) * 0.5, y0 - Math.max(40, h * 0.45), x1, y1);
  } else if (shapeType === 'rect') {
    ctx.beginPath();
    ctx.rect(x, y, w, h);
  } else if (shapeType === 'roundRect') {
    const r = Math.min(w, h) * 0.2;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  } else if (shapeType === 'circle') {
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  } else if (shapeType === 'triangle') {
    ctx.beginPath();
    ctx.moveTo(cx, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
  } else if (shapeType === 'rightTriangle') {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
  } else if (shapeType === 'diamond') {
    polygon(4, -Math.PI / 2);
  } else if (shapeType === 'pentagon') {
    polygon(5, -Math.PI / 2);
  } else if (shapeType === 'hexagon') {
    polygon(6, 0);
  } else if (shapeType === 'star4') {
    star(4);
  } else if (shapeType === 'star5') {
    star(5);
  } else if (shapeType === 'star6') {
    star(6);
  } else if (shapeType.startsWith('arrow')) {
    ctx.save();
    ctx.translate(cx, cy);
    if (shapeType === 'arrowLeft') ctx.rotate(Math.PI);
    else if (shapeType === 'arrowUp') ctx.rotate(-Math.PI / 2);
    else if (shapeType === 'arrowDown') ctx.rotate(Math.PI / 2);
    const aw = shapeType === 'arrowUp' || shapeType === 'arrowDown' ? h : w;
    const ah = shapeType === 'arrowUp' || shapeType === 'arrowDown' ? w : h;
    ctx.beginPath();
    ctx.moveTo(-aw / 2, -ah * 0.22);
    ctx.lineTo(aw * 0.08, -ah * 0.22);
    ctx.lineTo(aw * 0.08, -ah / 2);
    ctx.lineTo(aw / 2, 0);
    ctx.lineTo(aw * 0.08, ah / 2);
    ctx.lineTo(aw * 0.08, ah * 0.22);
    ctx.lineTo(-aw / 2, ah * 0.22);
    ctx.closePath();
    if (opts.filled !== false) ctx.fill();
    if (opts.stroked !== false) ctx.stroke();
    ctx.restore();
    ctx.restore();
    return;
  } else if (shapeType === 'callout') {
    const bh = h * 0.76;
    const r = Math.min(w, bh) * 0.16;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + bh, r);
    ctx.arcTo(x + w, y + bh, x + w * 0.35, y + bh, r);
    ctx.lineTo(x + w * 0.35, y + bh);
    ctx.lineTo(x + w * 0.16, y + h);
    ctx.lineTo(x + w * 0.22, y + bh);
    ctx.arcTo(x, y + bh, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  } else if (shapeType === 'lightning') {
    ctx.beginPath();
    ctx.moveTo(x + w * 0.56, y);
    ctx.lineTo(x + w * 0.15, y + h * 0.54);
    ctx.lineTo(x + w * 0.48, y + h * 0.54);
    ctx.lineTo(x + w * 0.36, y + h);
    ctx.lineTo(x + w * 0.85, y + h * 0.42);
    ctx.lineTo(x + w * 0.52, y + h * 0.42);
    ctx.closePath();
  } else if (shapeType === 'heart') {
    ctx.beginPath();
    ctx.moveTo(cx, y + h * 0.88);
    ctx.bezierCurveTo(x - w * 0.1, y + h * 0.52, x + w * 0.08, y + h * 0.05, cx, y + h * 0.32);
    ctx.bezierCurveTo(x + w * 0.92, y + h * 0.05, x + w * 1.1, y + h * 0.52, cx, y + h * 0.88);
    ctx.closePath();
  }

  if (!isOpen && opts.filled !== false) ctx.fill();
  if (opts.stroked !== false || isOpen) ctx.stroke();
  ctx.restore();
}

// ============================================================================
// Magic Select Cutout Engine (Paint 3D subject extraction + background autofill)
// ============================================================================

export function runMagicSelect(sourceCanvas, box, strokes = [], autofillBackground = true) {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const bx = Math.max(0, Math.floor(box.x));
  const by = Math.max(0, Math.floor(box.y));
  const bw = Math.min(w - bx, Math.max(8, Math.floor(box.w)));
  const bh = Math.min(h - by, Math.max(8, Math.floor(box.h)));

  const srcCtx = sourceCanvas.getContext('2d');
  const fullImg = srcCtx.getImageData(0, 0, w, h);
  const data = fullImg.data;

  // Sample border colors of the bounding box as background seeds
  const bgSamples = [];
  const sampleAt = (px, py) => {
    const i = (py * w + px) * 4;
    if (data[i + 3] > 20) bgSamples.push([data[i], data[i + 1], data[i + 2]]);
  };
  const stepX = Math.max(1, Math.floor(bw / 24));
  const stepY = Math.max(1, Math.floor(bh / 24));
  for (let x = bx; x < bx + bw; x += stepX) {
    sampleAt(x, by);
    sampleAt(x, Math.min(h - 1, by + bh - 1));
  }
  for (let y = by; y < by + bh; y += stepY) {
    sampleAt(bx, y);
    sampleAt(Math.min(w - 1, bx + bw - 1), y);
  }

  // Add user-painted remove strokes to bgSamples & keep strokes as fgSamples
  const fgSamples = [];
  const forcedMask = new Int8Array(bw * bh); // 1 = keep, -1 = remove
  for (const s of strokes) {
    const r = Math.max(4, s.radius || 12);
    for (const pt of s.points || []) {
      const lx = Math.floor(pt.x) - bx;
      const ly = Math.floor(pt.y) - by;
      if (lx >= 0 && ly >= 0 && lx < bw && ly < bh) {
        const i = ((by + ly) * w + (bx + lx)) * 4;
        const rgb = [data[i], data[i + 1], data[i + 2]];
        if (s.mode === 'add') fgSamples.push(rgb);
        else bgSamples.push(rgb);
        for (let dy = -r; dy <= r; dy++) {
          for (let dx = -r; dx <= r; dx++) {
            if (dx * dx + dy * dy > r * r) continue;
            const nx = lx + dx;
            const ny = ly + dy;
            if (nx >= 0 && ny >= 0 && nx < bw && ny < bh) {
              forcedMask[ny * bw + nx] = s.mode === 'add' ? 1 : -1;
            }
          }
        }
      }
    }
  }

  const distSq = (r, g, b, list) => {
    let best = Infinity;
    for (let k = 0; k < list.length; k++) {
      const dr = r - list[k][0];
      const dg = g - list[k][1];
      const db = b - list[k][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < best) best = d;
    }
    return best;
  };

  // Initial foreground mask inside box
  const mask = new Uint8Array(bw * bh);
  const bgThreshSq = 46 * 46;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const p = y * bw + x;
      if (forcedMask[p] === 1) { mask[p] = 1; continue; }
      if (forcedMask[p] === -1) { mask[p] = 0; continue; }
      const i = ((by + y) * w + (bx + x)) * 4;
      if (data[i + 3] < 16) { mask[p] = 0; continue; }
      const dBg = bgSamples.length ? distSq(data[i], data[i + 1], data[i + 2], bgSamples) : Infinity;
      const dFg = fgSamples.length ? distSq(data[i], data[i + 1], data[i + 2], fgSamples) : Infinity;
      mask[p] = dBg > bgThreshSq || (fgSamples.length && dFg < dBg * 0.85) ? 1 : 0;
    }
  }

  // Create cutout canvas
  const cutout = document.createElement('canvas');
  cutout.width = bw;
  cutout.height = bh;
  const cutCtx = cutout.getContext('2d');
  const cutImg = cutCtx.createImageData(bw, bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const p = y * bw + x;
      if (!mask[p]) continue;
      const si = ((by + y) * w + (bx + x)) * 4;
      const di = p * 4;
      cutImg.data[di] = data[si];
      cutImg.data[di + 1] = data[si + 1];
      cutImg.data[di + 2] = data[si + 2];
      cutImg.data[di + 3] = data[si + 3];
    }
  }
  cutCtx.putImageData(cutImg, 0, 0);

  // Auto-fill background behind the extracted subject (horizontal border interpolation)
  if (autofillBackground) {
    const out = new Uint8ClampedArray(data);
    for (let y = 0; y < bh; y++) {
      let leftColor = null;
      let rightColor = null;
      const sy = by + y;
      const li = (sy * w + Math.max(0, bx - 1)) * 4;
      const ri = (sy * w + Math.min(w - 1, bx + bw)) * 4;
      leftColor = [data[li], data[li + 1], data[li + 2], data[li + 3]];
      rightColor = [data[ri], data[ri + 1], data[ri + 2], data[ri + 3]];
      for (let x = 0; x < bw; x++) {
        if (!mask[y * bw + x]) continue;
        const t = x / Math.max(1, bw - 1);
        const di = (sy * w + bx + x) * 4;
        out[di] = Math.round(leftColor[0] * (1 - t) + rightColor[0] * t);
        out[di + 1] = Math.round(leftColor[1] * (1 - t) + rightColor[1] * t);
        out[di + 2] = Math.round(leftColor[2] * (1 - t) + rightColor[2] * t);
        out[di + 3] = Math.round(leftColor[3] * (1 - t) + rightColor[3] * t);
      }
    }
    srcCtx.putImageData(new ImageData(out, w, h), 0, 0);
  }

  return { cutout, box: { x: bx, y: by, w: bw, h: bh } };
}

// ============================================================================
// Three.js 3D Scene Engine (Primitives, 3D Doodles, Starter Models, 3D Text, Lighting Wheel, GLB Export)
// Built strictly on the exports of Rubicon's bundled web/vendor/three.js (zero extra deps).
// ============================================================================

function buildIndexedGeometry(positions, indices) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  if (indices) geo.setIndex(indices);
  const nonIdx = geo.index ? geo.toNonIndexed() : geo;
  if (nonIdx !== geo) geo.dispose();
  nonIdx.computeVertexNormals();
  return nonIdx;
}

function makeBoxGeo(w = 1.5, h = 1.5, d = 1.5) {
  const hw = w / 2, hh = h / 2, hd = d / 2;
  const p = [];
  const quad = (a, b, c, dPt) => { p.push(...a, ...b, ...c, ...a, ...c, ...dPt); };
  quad([-hw, -hh, hd], [hw, -hh, hd], [hw, hh, hd], [-hw, hh, hd]); // +Z
  quad([hw, -hh, -hd], [-hw, -hh, -hd], [-hw, hh, -hd], [hw, hh, -hd]); // -Z
  quad([-hw, hh, hd], [hw, hh, hd], [hw, hh, -hd], [-hw, hh, -hd]); // +Y
  quad([-hw, -hh, -hd], [hw, -hh, -hd], [hw, -hh, hd], [-hw, -hh, hd]); // -Y
  quad([hw, -hh, hd], [hw, -hh, -hd], [hw, hh, -hd], [hw, hh, hd]); // +X
  quad([-hw, -hh, -hd], [-hw, -hh, hd], [-hw, hh, hd], [-hw, hh, -hd]); // -X
  return buildIndexedGeometry(p, null);
}

function makeCylinderGeo(rTop = 0.75, rBot = 0.75, height = 1.7, segs = 28) {
  const hh = height / 2;
  const p = [];
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const t0 = [c0 * rTop, hh, s0 * rTop], t1 = [c1 * rTop, hh, s1 * rTop];
    const b0 = [c0 * rBot, -hh, s0 * rBot], b1 = [c1 * rBot, -hh, s1 * rBot];
    if (rTop > 0.001) {
      p.push(...b0, ...t1, ...t0, ...b0, ...b1, ...t1);
      p.push(0, hh, 0, ...t0, ...t1);
    } else {
      p.push(...b0, ...b1, 0, hh, 0);
    }
    if (rBot > 0.001) p.push(0, -hh, 0, ...b1, ...b0);
  }
  return buildIndexedGeometry(p, null);
}

function makeTorusGeo(R = 0.78, r = 0.28, majorSegs = 32, minorSegs = 16) {
  const p = [];
  const pt = (u, v) => [
    (R + r * Math.cos(v)) * Math.cos(u),
    (R + r * Math.cos(v)) * Math.sin(u),
    r * Math.sin(v),
  ];
  for (let i = 0; i < majorSegs; i++) {
    const u0 = (i / majorSegs) * Math.PI * 2;
    const u1 = ((i + 1) / majorSegs) * Math.PI * 2;
    for (let j = 0; j < minorSegs; j++) {
      const v0 = (j / minorSegs) * Math.PI * 2;
      const v1 = ((j + 1) / minorSegs) * Math.PI * 2;
      const a = pt(u0, v0), b = pt(u1, v0), c = pt(u1, v1), d = pt(u0, v1);
      p.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  }
  return buildIndexedGeometry(p, null);
}

function makeCapsuleGeo(r = 0.55, length = 0.9, segs = 20) {
  const g = new THREE.Group();
  const cyl = new THREE.Mesh(makeCylinderGeo(r, r, length, segs));
  const top = new THREE.Mesh(new THREE.SphereGeometry(r, segs, 14));
  top.position.y = length / 2;
  const bot = new THREE.Mesh(new THREE.SphereGeometry(r, segs, 14));
  bot.position.y = -length / 2;
  g.add(cyl, top, bot);
  return g;
}

function applyProceduralVertexColors(meshOrGroup, colorHex, textureId, stickerCanvas) {
  const baseCol = new THREE.Color(colorHex || '#f2b544');
  const texCanvas = stickerCanvas || (textureId && textureId !== 'none' ? createProceduralTextureCanvas(textureId, colorHex) : null);
  const texData = texCanvas ? texCanvas.getContext('2d').getImageData(0, 0, texCanvas.width, texCanvas.height) : null;

  meshOrGroup.traverse((n) => {
    if (!n.isMesh || !n.geometry?.attributes?.position) return;
    if (n.material?.color?.getHex?.() === 0x1a1e2a) return;
    if (!texData) {
      n.geometry.deleteAttribute('color');
      return;
    }
    const pos = n.geometry.attributes.position;
    n.geometry.computeBoundingBox();
    const bb = n.geometry.boundingBox;
    const sx = Math.max(0.001, bb.max.x - bb.min.x);
    const sy = Math.max(0.001, bb.max.y - bb.min.y);
    const colors = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const u = Math.max(0, Math.min(0.999, (pos.getX(i) - bb.min.x) / sx));
      const v = Math.max(0, Math.min(0.999, 1 - (pos.getY(i) - bb.min.y) / sy));
      const tx = Math.floor(u * texData.width);
      const ty = Math.floor(v * texData.height);
      const idx = (ty * texData.width + tx) * 4;
      const a = texData.data[idx + 3] / 255;
      colors[i * 3] = (texData.data[idx] / 255) * a + baseCol.r * (1 - a);
      colors[i * 3 + 1] = (texData.data[idx + 1] / 255) * a + baseCol.g * (1 - a);
      colors[i * 3 + 2] = (texData.data[idx + 2] / 255) * a + baseCol.b * (1 - a);
    }
    n.geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  });
}

function makeMaterial(colorHex, finishId = 'matte', hasVertexColors = false) {
  const fin = PAINT3D_FINISHES.find((f) => f.id === finishId) || PAINT3D_FINISHES[0];
  return new THREE.MeshStandardMaterial({
    color: hasVertexColors ? 0xffffff : new THREE.Color(colorHex || '#f2b544'),
    vertexColors: hasVertexColors,
    roughness: fin.roughness,
    metalness: fin.metalness,
    side: THREE.DoubleSide,
  });
}

function buildPrimitiveMesh(kind, material) {
  if (kind === 'capsule') {
    const g = makeCapsuleGeo(0.52, 0.85, 20);
    g.traverse((n) => { if (n.isMesh) n.material = material; });
    return g;
  }
  let geo;
  switch (kind) {
    case 'sphere': geo = new THREE.SphereGeometry(0.95, 28, 20); break;
    case 'hemisphere': geo = new THREE.SphereGeometry(0.95, 28, 16, 0, Math.PI * 2, 0, Math.PI / 2); break;
    case 'cone': geo = makeCylinderGeo(0, 0.9, 1.8, 28); break;
    case 'cylinder': geo = makeCylinderGeo(0.75, 0.75, 1.7, 28); break;
    case 'torus': geo = makeTorusGeo(0.78, 0.28, 28, 14); break;
    case 'pyramid': geo = makeCylinderGeo(0, 1.0, 1.7, 4); break;
    case 'roundedBlock': geo = makeBoxGeo(1.45, 1.45, 1.45); break;
    default: geo = makeBoxGeo(1.5, 1.5, 1.5); break;
  }
  return new THREE.Mesh(geo, material);
}

function buildStarterModel(kind, material) {
  const g = new THREE.Group();
  const part = (geoOrGroup, pos, rot = [0, 0, 0], mat = material) => {
    const m = geoOrGroup.isObject3D ? geoOrGroup : new THREE.Mesh(geoOrGroup, mat);
    if (geoOrGroup.isObject3D) m.traverse((n) => { if (n.isMesh) n.material = mat; });
    m.position.set(pos[0], pos[1], pos[2]);
    m.rotation.set(rot[0], rot[1], rot[2]);
    g.add(m);
    return m;
  };
  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x1a1e2a, roughness: 0.2 });

  if (kind === 'man' || kind === 'woman') {
    part(new THREE.SphereGeometry(0.34, 22, 16), [0, 1.18, 0]);
    part(new THREE.SphereGeometry(0.05, 10, 10), [-0.11, 1.22, 0.3], [0, 0, 0], eyeMat);
    part(new THREE.SphereGeometry(0.05, 10, 10), [0.11, 1.22, 0.3], [0, 0, 0], eyeMat);
    if (kind === 'woman') {
      part(makeCylinderGeo(0.24, 0.56, 1.15, 22), [0, 0.25, 0]);
      part(new THREE.SphereGeometry(0.37, 18, 14), [0, 1.24, -0.06]);
    } else {
      part(makeCapsuleGeo(0.32, 0.55, 16), [0, 0.42, 0]);
    }
    part(makeCapsuleGeo(0.11, 0.55, 12), [-0.46, 0.42, 0], [0, 0, 0.22]);
    part(makeCapsuleGeo(0.11, 0.55, 12), [0.46, 0.42, 0], [0, 0, -0.22]);
    part(makeCapsuleGeo(0.12, 0.65, 12), [-0.18, -0.55, 0]);
    part(makeCapsuleGeo(0.12, 0.65, 12), [0.18, -0.55, 0]);
  } else if (kind === 'dog' || kind === 'cat') {
    part(makeCapsuleGeo(0.38, 0.78, 16), [0, 0.1, 0], [0, 0, Math.PI / 2]);
    part(new THREE.SphereGeometry(0.34, 20, 14), [0.68, 0.48, 0]);
    part(new THREE.SphereGeometry(0.05, 10, 10), [0.94, 0.55, 0.13], [0, 0, 0], eyeMat);
    part(new THREE.SphereGeometry(0.05, 10, 10), [0.94, 0.55, -0.13], [0, 0, 0], eyeMat);
    if (kind === 'dog') {
      part(makeCapsuleGeo(0.12, 0.24, 12), [0.98, 0.36, 0], [0, 0, Math.PI / 2]);
      part(makeBoxGeo(0.14, 0.36, 0.12), [0.58, 0.48, 0.32], [0.25, 0, 0]);
      part(makeBoxGeo(0.14, 0.36, 0.12), [0.58, 0.48, -0.32], [-0.25, 0, 0]);
      part(makeCapsuleGeo(0.07, 0.36, 10), [-0.72, 0.36, 0], [0, 0, -0.7]);
    } else {
      part(makeCylinderGeo(0, 0.12, 0.3, 12), [0.66, 0.85, 0.18], [0.2, 0, 0]);
      part(makeCylinderGeo(0, 0.12, 0.3, 12), [0.66, 0.85, -0.18], [-0.2, 0, 0]);
      part(makeCapsuleGeo(0.06, 0.65, 10), [-0.75, 0.55, 0], [0, 0, -0.45]);
    }
    for (const lx of [-0.36, 0.36]) {
      for (const lz of [-0.2, 0.2]) {
        part(makeCapsuleGeo(0.09, 0.42, 12), [lx, -0.34, lz]);
      }
    }
  } else if (kind === 'fish') {
    const body = part(new THREE.SphereGeometry(0.65, 24, 16), [0, 0, 0]);
    body.scale.set(1.45, 0.85, 0.55);
    part(makeCylinderGeo(0, 0.55, 0.72, 4), [-1.15, 0, 0], [0, 0, -Math.PI / 2]);
    part(makeCylinderGeo(0, 0.28, 0.5, 4), [0.05, 0.65, 0], [0, 0, 0.3]);
    part(new THREE.SphereGeometry(0.08, 12, 12), [0.55, 0.18, 0.32], [0, 0, 0], eyeMat);
    part(new THREE.SphereGeometry(0.08, 12, 12), [0.55, 0.18, -0.32], [0, 0, 0], eyeMat);
  }
  return g;
}

function build3DDoodleMesh(mode, normPoints, material, thickness = 0.18) {
  if (!normPoints || normPoints.length < 2) return buildPrimitiveMesh('sphere', material);
  let cx = 0, cy = 0;
  for (const pt of normPoints) { cx += pt.x; cy += pt.y; }
  cx /= normPoints.length;
  cy /= normPoints.length;
  const pts = normPoints.map((pt) => ({ x: pt.x - cx, y: pt.y - cy }));

  if (mode === 'tube') {
    const p = [];
    const segs = 12;
    const rad = Math.max(0.06, thickness);
    const rings = pts.map((pt, idx) => {
      const prev = pts[Math.max(0, idx - 1)];
      const next = pts[Math.min(pts.length - 1, idx + 1)];
      const tx = next.x - prev.x;
      const ty = next.y - prev.y;
      const len = Math.hypot(tx, ty) || 1;
      const nx = -ty / len;
      const ny = tx / len;
      const ring = [];
      for (let j = 0; j < segs; j++) {
        const a = (j / segs) * Math.PI * 2;
        const c = Math.cos(a) * rad;
        const s = Math.sin(a) * rad;
        ring.push([pt.x + nx * c, pt.y + ny * c, s]);
      }
      return ring;
    });
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < segs; j++) {
        const jn = (j + 1) % segs;
        const a = rings[i][j], b = rings[i + 1][j], c = rings[i + 1][jn], d = rings[i][jn];
        p.push(...a, ...b, ...c, ...a, ...c, ...d);
      }
    }
    return new THREE.Mesh(buildIndexedGeometry(p, null), material);
  }

  // Soft Edge (puffy pillow) or Sharp Edge (extruded slab) closed silhouette
  const depth = mode === 'softDoodle' ? 0.42 : 0.36;
  const puff = mode === 'softDoodle' ? 0.68 : depth / 2;
  const p = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const zf = depth / 2, zb = -depth / 2;
    // Front & back fan from centroid (puffed center for Soft Edge!)
    p.push(0, 0, puff, a.x, a.y, zf, b.x, b.y, zf);
    p.push(0, 0, -puff, b.x, b.y, zb, a.x, a.y, zb);
    // Side walls
    p.push(a.x, a.y, zb, b.x, b.y, zb, b.x, b.y, zf);
    p.push(a.x, a.y, zb, b.x, b.y, zf, a.x, a.y, zf);
  }
  return new THREE.Mesh(buildIndexedGeometry(p, null), material);
}

function buildExtrudedCanvasMesh(canvas, worldH, depth, colorHex, finishId, useCanvasColors) {
  const gw = 72;
  const gh = Math.max(12, Math.round(gw * (canvas.height / Math.max(1, canvas.width))));
  const tmp = document.createElement('canvas');
  tmp.width = gw;
  tmp.height = gh;
  const tctx = tmp.getContext('2d');
  tctx.drawImage(canvas, 0, 0, gw, gh);
  const img = tctx.getImageData(0, 0, gw, gh).data;

  const worldW = worldH * (gw / gh);
  const cw = worldW / gw;
  const ch = worldH / gh;
  const hz = depth / 2;
  const pos = [];
  const col = [];
  const solid = (x, y) => x >= 0 && y >= 0 && x < gw && y < gh && img[(y * gw + x) * 4 + 3] > 64;
  const pushQuad = (a, b, c, d, r, g, bl) => {
    pos.push(...a, ...b, ...c, ...a, ...c, ...d);
    for (let k = 0; k < 6; k++) col.push(r, g, bl);
  };
  const fallback = new THREE.Color(colorHex || '#f2b544');

  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      if (!solid(x, y)) continue;
      const i = (y * gw + x) * 4;
      const r = useCanvasColors ? img[i] / 255 : fallback.r;
      const g = useCanvasColors ? img[i + 1] / 255 : fallback.g;
      const b = useCanvasColors ? img[i + 2] / 255 : fallback.b;
      const x0 = (x - gw / 2) * cw, x1 = x0 + cw;
      const y1 = (gh / 2 - y) * ch, y0 = y1 - ch;
      pushQuad([x0, y0, hz], [x1, y0, hz], [x1, y1, hz], [x0, y1, hz], r, g, b);
      pushQuad([x1, y0, -hz], [x0, y0, -hz], [x0, y1, -hz], [x1, y1, -hz], r, g, b);
      if (!solid(x - 1, y)) pushQuad([x0, y0, -hz], [x0, y0, hz], [x0, y1, hz], [x0, y1, -hz], r * 0.85, g * 0.85, b * 0.85);
      if (!solid(x + 1, y)) pushQuad([x1, y0, hz], [x1, y0, -hz], [x1, y1, -hz], [x1, y1, hz], r * 0.85, g * 0.85, b * 0.85);
      if (!solid(x, y - 1)) pushQuad([x0, y1, hz], [x1, y1, hz], [x1, y1, -hz], [x0, y1, -hz], r * 0.9, g * 0.9, b * 0.9);
      if (!solid(x, y + 1)) pushQuad([x0, y0, -hz], [x1, y0, -hz], [x1, y0, hz], [x0, y0, hz], r * 0.8, g * 0.8, b * 0.8);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  return new THREE.Mesh(geo, makeMaterial(colorHex, finishId, true));
}

function build3DTextObject(text, colorHex, finishId) {
  const c = document.createElement('canvas');
  c.width = 480;
  c.height = 140;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 480, 140);
  ctx.fillStyle = colorHex || '#f2b544';
  ctx.font = 'bold 88px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text || '3D TEXT', 240, 74);
  return buildExtrudedCanvasMesh(c, 1.15, 0.28, colorHex, finishId, false);
}

function buildCutout3DObject(cutoutCanvas, finishId = 'matte') {
  return buildExtrudedCanvasMesh(cutoutCanvas, 2.1, 0.14, '#ffffff', finishId, true);
}

function makeWireBox(box) {
  const { min, max } = box;
  const p = [
    min.x, min.y, min.z, max.x, min.y, min.z,  max.x, min.y, min.z, max.x, max.y, min.z,
    max.x, max.y, min.z, min.x, max.y, min.z,  min.x, max.y, min.z, min.x, min.y, min.z,
    min.x, min.y, max.z, max.x, min.y, max.z,  max.x, min.y, max.z, max.x, max.y, max.z,
    max.x, max.y, max.z, min.x, max.y, max.z,  min.x, max.y, max.z, min.x, min.y, max.z,
    min.x, min.y, min.z, min.x, min.y, max.z,  max.x, min.y, min.z, max.x, min.y, max.z,
    max.x, max.y, min.z, max.x, max.y, max.z,  min.x, max.y, min.z, min.x, max.y, max.z,
  ];
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  return geo;
}

export class Paint3DSceneController {
  constructor(webglCanvas, paintCanvas) {
    this.webglCanvas = webglCanvas;
    this.paintCanvas = paintCanvas;
    this.width = paintCanvas.width || 1280;
    this.height = paintCanvas.height || 720;
    this.is3DView = false;
    this.orbitYaw = 0;
    this.orbitPitch = 0;
    this.orbitDist = 10.6;
    this.lightAngle = 45;
    this.lightElevation = 42;
    this.items = [];
    this.selectedId = null;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, this.width / Math.max(1, this.height), 0.1, 100);
    this.renderer = new THREE.WebGLRenderer({
      canvas: webglCanvas,
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setSize(this.width, this.height, false);

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x3b4460, 0.72);
    this.scene.add(this.hemi);
    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
    this.scene.add(this.keyLight);
    this.rimLight = new THREE.DirectionalLight(0x9ec5ff, 0.38);
    this.rimLight.position.set(-5, -3, -6);
    this.scene.add(this.rimLight);

    // Subtle 3D canvas frame visible in 3D View so users see the 2D canvas plane in space
    const aspect = this.width / Math.max(1, this.height);
    this.canvasBackdrop = new THREE.Mesh(
      makeBoxGeo(8 * aspect, 8, 0.04),
      new THREE.MeshBasicMaterial({ color: 0x262d40, transparent: true, opacity: 0.35 }),
    );
    this.canvasBackdrop.visible = false;
    this.scene.add(this.canvasBackdrop);

    this.selBox = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xf2b544 }),
    );
    this.selBox.visible = false;
    this.scene.add(this.selBox);

    this.updateLighting();
    this.updateCamera();
  }

  resize(w, h) {
    this.width = Math.max(16, w);
    this.height = Math.max(16, h);
    this.renderer.setSize(this.width, this.height, false);
    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();
    this.canvasBackdrop.geometry.dispose();
    this.canvasBackdrop.geometry = makeBoxGeo(8 * (this.width / this.height), 8, 0.04);
    this.render();
  }

  syncCanvasTexture() {
    if (this.is3DView) this.render();
  }

  set3DView(enabled) {
    this.is3DView = Boolean(enabled);
    this.canvasBackdrop.visible = this.is3DView;
    if (!this.is3DView) {
      this.orbitYaw = 0;
      this.orbitPitch = 0;
      this.orbitDist = 10.6;
    } else if (this.orbitYaw === 0 && this.orbitPitch === 0) {
      this.orbitYaw = 0.45;
      this.orbitPitch = 0.2;
      this.orbitDist = 11.5;
    }
    this.updateCamera();
    this.render();
  }

  orbitBy(dx, dy) {
    if (!this.is3DView) return;
    this.orbitYaw -= dx * 0.008;
    this.orbitPitch = Math.max(-1.2, Math.min(1.2, this.orbitPitch + dy * 0.008));
    this.updateCamera();
    this.render();
  }

  zoomBy(delta) {
    if (!this.is3DView) return;
    this.orbitDist = Math.max(4, Math.min(24, this.orbitDist + delta * 0.01));
    this.updateCamera();
    this.render();
  }

  updateCamera() {
    const dist = this.is3DView ? this.orbitDist : 10.6;
    const x = Math.sin(this.orbitYaw) * Math.cos(this.orbitPitch) * dist;
    const y = Math.sin(this.orbitPitch) * dist;
    const z = Math.cos(this.orbitYaw) * Math.cos(this.orbitPitch) * dist;
    this.camera.position.set(x, y, z);
    this.camera.lookAt(0, 0, 0);
  }

  setLightWheel(angleDeg, elevationDeg, effect) {
    if (typeof angleDeg === 'number') this.lightAngle = angleDeg;
    if (typeof elevationDeg === 'number') this.lightElevation = elevationDeg;
    if (effect) {
      this.keyLight.color.set(effect.lightColor || '#ffffff');
      this.hemi.intensity = effect.ambient ?? 0.72;
      this.keyLight.intensity = effect.intensity ?? 1.15;
    }
    this.updateLighting();
    this.render();
  }

  updateLighting() {
    const rad = (this.lightAngle * Math.PI) / 180;
    const el = (this.lightElevation * Math.PI) / 180;
    const r = 10;
    this.keyLight.position.set(
      Math.cos(rad) * Math.cos(el) * r,
      Math.sin(el) * r,
      Math.sin(rad) * Math.cos(el) * r + 4,
    );
  }

  _registerItem(name, kind, meshOrGroup, meta = {}) {
    const id = `obj3d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const group = new THREE.Group();
    group.name = name;
    group.add(meshOrGroup);
    group.position.set(meta.x ?? 0, meta.y ?? 0, meta.z ?? 1.2);
    this.scene.add(group);
    const rec = {
      id,
      name,
      kind,
      group,
      color: meta.color || '#f2b544',
      finish: meta.finish || 'matte',
      texture: meta.texture || 'none',
      stickerCanvas: null,
      textValue: meta.textValue || '',
    };
    this.items.push(rec);
    this.selectedId = id;
    if (rec.texture && rec.texture !== 'none') this.updateSelectedMaterial({ texture: rec.texture });
    this.render();
    return rec;
  }

  addPrimitive(kind, color, finish, texture) {
    const mat = makeMaterial(color, finish, false);
    const mesh = buildPrimitiveMesh(kind, mat);
    return this._registerItem(kind[0].toUpperCase() + kind.slice(1), kind, mesh, { color, finish, texture });
  }

  addStarterModel(kind, color, finish, texture) {
    const mat = makeMaterial(color, finish, false);
    const model = buildStarterModel(kind, mat);
    return this._registerItem(kind[0].toUpperCase() + kind.slice(1), `model:${kind}`, model, { color, finish, texture });
  }

  addDoodle(mode, canvasPoints, color, finish, thicknessPx = 14) {
    const aspect = this.width / Math.max(1, this.height);
    const worldH = 8;
    const worldW = worldH * aspect;
    const normPts = canvasPoints.map((pt) => ({
      x: (pt.x / Math.max(1, this.width) - 0.5) * worldW,
      y: -(pt.y / Math.max(1, this.height) - 0.5) * worldH,
    }));
    let cx = 0, cy = 0;
    for (const p of normPts) { cx += p.x; cy += p.y; }
    cx /= Math.max(1, normPts.length);
    cy /= Math.max(1, normPts.length);
    const mat = makeMaterial(color, finish, false);
    const mesh = build3DDoodleMesh(mode, normPts, mat, (thicknessPx / 120) * 0.65);
    return this._registerItem(`3D ${mode}`, `doodle:${mode}`, mesh, { color, finish, x: cx, y: cy, z: 1.2 });
  }

  add3DText(text, color, finish) {
    const obj = build3DTextObject(text, color, finish);
    return this._registerItem(`3D Text: ${text.slice(0, 14)}`, 'text3d', obj, { color, finish, textValue: text });
  }

  addCutoutSticker3D(cutoutCanvas, name = '3D Cutout') {
    const obj = buildCutout3DObject(cutoutCanvas, 'matte');
    return this._registerItem(name, 'cutout3d', obj, { z: 1.4 });
  }

  getSelected() {
    return this.items.find((i) => i.id === this.selectedId) || null;
  }

  updateSelectedMaterial({ color, finish, texture, stickerCanvas } = {}) {
    const rec = this.getSelected();
    if (!rec) return;
    if (color !== undefined) rec.color = color;
    if (finish !== undefined) rec.finish = finish;
    if (texture !== undefined) rec.texture = texture;
    if (stickerCanvas !== undefined) rec.stickerCanvas = stickerCanvas;
    if (rec.kind === 'cutout3d') return;
    if (rec.kind === 'text3d') {
      const next = build3DTextObject(rec.textValue || '3D TEXT', rec.color, rec.finish);
      rec.group.clear();
      rec.group.add(next);
      this.render();
      return;
    }
    const useVC = Boolean(rec.stickerCanvas || (rec.texture && rec.texture !== 'none'));
    applyProceduralVertexColors(rec.group, rec.color, rec.texture, rec.stickerCanvas);
    const mat = makeMaterial(rec.color, rec.finish, useVC);
    rec.group.traverse((n) => {
      if (n.isMesh && n.material && n.material.color?.getHex?.() !== 0x1a1e2a) {
        n.material = mat;
      }
    });
    this.render();
  }

  duplicateSelected() {
    const rec = this.getSelected();
    if (!rec) return null;
    const clone = rec.group.clone(true);
    clone.position.x += 0.5;
    clone.position.y -= 0.3;
    const id = `obj3d_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.scene.add(clone);
    const next = { ...rec, id, name: `${rec.name} Copy`, group: clone };
    this.items.push(next);
    this.selectedId = id;
    this.render();
    return next;
  }

  deleteSelected() {
    const idx = this.items.findIndex((i) => i.id === this.selectedId);
    if (idx < 0) return;
    const [removed] = this.items.splice(idx, 1);
    this.scene.remove(removed.group);
    this.selectedId = this.items[this.items.length - 1]?.id || null;
    this.render();
  }

  pickAtClientPoint(clientX, clientY) {
    const rect = this.webglCanvas.getBoundingClientRect();
    const nx = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ny = -(((clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1);
    let best = null;
    let bestZ = Infinity;
    for (const item of this.items) {
      const box = new THREE.Box3().setFromObject(item.group);
      const pts = [
        new THREE.Vector3(box.min.x, box.min.y, box.min.z),
        new THREE.Vector3(box.max.x, box.min.y, box.min.z),
        new THREE.Vector3(box.min.x, box.max.y, box.min.z),
        new THREE.Vector3(box.max.x, box.max.y, box.min.z),
        new THREE.Vector3(box.min.x, box.min.y, box.max.z),
        new THREE.Vector3(box.max.x, box.min.y, box.max.z),
        new THREE.Vector3(box.min.x, box.max.y, box.max.z),
        new THREE.Vector3(box.max.x, box.max.y, box.max.z),
      ].map((v) => v.project(this.camera));
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, avgZ = 0;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
        avgZ += p.z;
      }
      avgZ /= pts.length;
      if (nx >= minX && nx <= maxX && ny >= minY && ny <= maxY && avgZ < bestZ) {
        bestZ = avgZ;
        best = item;
      }
    }
    this.selectedId = best?.id || null;
    this.render();
    return best;
  }

  moveSelectedByClientDelta(dxPx, dyPx) {
    const rec = this.getSelected();
    if (!rec) return;
    const rect = this.webglCanvas.getBoundingClientRect();
    const worldH = 8;
    const worldW = worldH * (this.width / Math.max(1, this.height));
    rec.group.position.x += (dxPx / Math.max(1, rect.width)) * worldW;
    rec.group.position.y -= (dyPx / Math.max(1, rect.height)) * worldH;
    this.render();
  }

  render(hideSelection = false) {
    const sel = !hideSelection ? this.getSelected() : null;
    if (sel) {
      const box = new THREE.Box3().setFromObject(sel.group);
      this.selBox.geometry.dispose();
      this.selBox.geometry = makeWireBox(box);
      this.selBox.visible = true;
    } else {
      this.selBox.visible = false;
    }
    this.renderer.render(this.scene, this.camera);
  }

  /** Export all 3D objects as a valid glTF 2.0 binary (.glb) Blob with zero external dependencies. */
  async exportGlbBlob() {
    if (!this.items.length) throw new Error('Add at least one 3D shape, doodle, or model before exporting GLB.');
    const chunks = [];
    const bufferViews = [];
    const accessors = [];
    const materials = [];
    const meshes = [];
    const nodes = [];
    let byteOffset = 0;

    const pushBin = (typed) => {
      const raw = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
      const pad = (4 - (raw.byteLength % 4)) % 4;
      const padded = new Uint8Array(raw.byteLength + pad);
      padded.set(raw);
      chunks.push(padded);
      const viewIdx = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset, byteLength: raw.byteLength });
      byteOffset += padded.byteLength;
      return viewIdx;
    };

    for (const item of this.items) {
      item.group.updateMatrixWorld(true);
      item.group.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry?.attributes?.position) return;
        const geo = obj.geometry.clone();
        geo.applyMatrix4(obj.matrixWorld);
        if (!geo.attributes.normal) geo.computeVertexNormals();
        const pos = new Float32Array(geo.attributes.position.array);
        const norm = new Float32Array(geo.attributes.normal.array);
        let min = [Infinity, Infinity, Infinity];
        let max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < pos.length; i += 3) {
          for (let k = 0; k < 3; k++) {
            if (pos[i + k] < min[k]) min[k] = pos[i + k];
            if (pos[i + k] > max[k]) max[k] = pos[i + k];
          }
        }
        const posView = pushBin(pos);
        const posAcc = accessors.length;
        accessors.push({ bufferView: posView, componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max });
        const normView = pushBin(norm);
        const normAcc = accessors.length;
        accessors.push({ bufferView: normView, componentType: 5126, count: norm.length / 3, type: 'VEC3' });

        let idxAcc;
        if (geo.index) {
          const idx = new Uint32Array(geo.index.array);
          const idxView = pushBin(idx);
          idxAcc = accessors.length;
          accessors.push({ bufferView: idxView, componentType: 5125, count: idx.length, type: 'SCALAR' });
        }

        const c = obj.material?.color;
        const matIdx = materials.length;
        materials.push({
          name: item.name,
          pbrMetallicRoughness: {
            baseColorFactor: c ? [c.r, c.g, c.b, 1] : [0.95, 0.71, 0.27, 1],
            roughnessFactor: obj.material?.roughness ?? 0.6,
            metallicFactor: obj.material?.metalness ?? 0.05,
          },
        });
        const meshIdx = meshes.length;
        meshes.push({
          name: item.name,
          primitives: [{
            attributes: { POSITION: posAcc, NORMAL: normAcc },
            ...(idxAcc !== undefined ? { indices: idxAcc } : {}),
            material: matIdx,
          }],
        });
        nodes.push({ name: item.name, mesh: meshIdx });
        geo.dispose();
      });
    }

    const binBuf = new Uint8Array(byteOffset);
    let off = 0;
    for (const c of chunks) { binBuf.set(c, off); off += c.byteLength; }

    const gltf = {
      asset: { version: '2.0', generator: 'Rubicon Photo Studio (Paint 3D)' },
      scene: 0,
      scenes: [{ nodes: nodes.map((_, i) => i) }],
      nodes,
      meshes,
      materials,
      accessors,
      bufferViews,
      buffers: [{ byteLength: binBuf.byteLength }],
    };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
    const jsonChunkLen = jsonBytes.byteLength + jsonPad;
    const totalLen = 12 + 8 + jsonChunkLen + 8 + binBuf.byteLength;
    const out = new ArrayBuffer(totalLen);
    const dv = new DataView(out);
    const u8 = new Uint8Array(out);
    dv.setUint32(0, 0x46546c67, true); // glTF
    dv.setUint32(4, 2, true);
    dv.setUint32(8, totalLen, true);
    dv.setUint32(12, jsonChunkLen, true);
    dv.setUint32(16, 0x4e4f534a, true); // JSON
    u8.set(jsonBytes, 20);
    for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.byteLength + i] = 0x20;
    const binHead = 20 + jsonChunkLen;
    dv.setUint32(binHead, binBuf.byteLength, true);
    dv.setUint32(binHead + 4, 0x004e4942, true); // BIN
    u8.set(binBuf, binHead + 8);
    return new Blob([out], { type: 'model/gltf-binary' });
  }

  dispose() {
    this.canvasTex?.dispose();
    this.renderer?.dispose();
  }
}
