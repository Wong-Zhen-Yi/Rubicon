/** Original effects inspired by the recovered catalog, shared by preview and export. */
export const transitionCatalog = [
  ['crossfade', 'Crossfade'],
  ['cross-blur', 'Cross blur'],
  ['fade-black', 'Fade through black'],
  ['fade-white', 'Fade through white'],
  ['push-up', 'Push up'],
  ['push-down', 'Push down'],
  ['push-left', 'Push left'],
  ['push-right', 'Push right'],
  ['zoom-in', 'Zoom in'],
  ['zoom-out', 'Zoom out'],
  ['glitch', 'Glitch'],
  ['spin', 'Spin'],
  ['blinds', 'Blinds'],
  ['page-turn', 'Page turn'],
  ['collage', 'Collage'],
  ['burn', 'Burn'],
  ['pixelate', 'Pixelate'],
  ['bloom', 'Bloom'],
  ['horizontal-banding', 'Horizontal banding'],
  ['diamond-vertical', 'Vertical diamond'],
  ['diamond-horizontal', 'Horizontal diamond'],
  ['diagonal-wipe', 'Diagonal soft wipe'],
  ['cube', 'Cube'],
  ['reveal', 'Reveal'],
  ['wipe-up', 'Wipe up'],
  ['wipe-down', 'Wipe down'],
  ['wipe-left', 'Wipe left'],
  ['wipe-right', 'Wipe right'],
  ['exchange', 'Exchange'],
  ['flicker', 'Flicker'],
  ['tile', 'Tile'],
  ['wipe', 'Soft wipe'],
  ['mask', 'Video mask'],
] as const;
export type TransitionEffect = (typeof transitionCatalog)[number][0];
export const transitionEffects = transitionCatalog.map(([id]) => id) as [
  TransitionEffect,
  ...TransitionEffect[],
];
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const smooth = (n: number) => {
  n = clamp(n);
  return n * n * (3 - 2 * n);
};
const ease = (n: number) => (n < 0.5 ? 8 * n ** 4 : 1 - 8 * (1 - n) ** 4);
const fract = (n: number) => n - Math.floor(n);

/** Straight RGBA inputs; alpha-aware mixing avoids dark fringes on transparent titles. */
export function blendTransition(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  height: number,
  progress: number,
  effect: TransitionEffect,
  mask?: Uint8Array
): Uint8Array {
  const p = clamp(progress),
    out = new Uint8Array(a.length);
  if (p === 0) return a.slice();
  if (p === 1) return b.slice();
  const e = ease(p),
    mid = Math.sin(Math.PI * p);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width,
        v = (y + 0.5) / height;
      let au = u,
        av = v,
        bu = u,
        bv = v,
        mix = p,
        light = 0;
      switch (effect) {
        case 'fade-black':
        case 'fade-white':
          mix = p < 0.5 ? 0 : 1;
          light = 1 - Math.abs(2 * p - 1);
          break;
        case 'push-left':
          au = u + e;
          bu = u + e - 1;
          mix = au >= 1 ? 1 : 0;
          break;
        case 'push-right':
          au = u - e;
          bu = u - e + 1;
          mix = au < 0 ? 1 : 0;
          break;
        case 'push-up':
          av = v + e;
          bv = v + e - 1;
          mix = av >= 1 ? 1 : 0;
          break;
        case 'push-down':
          av = v - e;
          bv = v - e + 1;
          mix = av < 0 ? 1 : 0;
          break;
        case 'wipe-left':
          mix = u > 1 - p ? 1 : 0;
          break;
        case 'wipe-right':
          mix = u < p ? 1 : 0;
          break;
        case 'wipe-up':
          mix = v > 1 - p ? 1 : 0;
          break;
        case 'wipe-down':
          mix = v < p ? 1 : 0;
          break;
        case 'wipe':
          mix = smooth((p - u + 0.05) / 0.1);
          break;
        case 'diagonal-wipe':
          mix = smooth((p - (u + v) / 2 + 0.08) / 0.16);
          break;
        case 'blinds':
          mix = fract(u * 10) < p ? 1 : 0;
          break;
        case 'horizontal-banding':
          mix = fract(v * 12 + (Math.floor(v * 12) % 2 ? u : -u) * 0.15) < p ? 1 : 0;
          break;
        case 'diamond-vertical':
          mix = Math.abs(u - 0.5) + Math.abs(v - 0.5) * 0.5 < p * 0.75 ? 1 : 0;
          break;
        case 'diamond-horizontal':
          mix = Math.abs(u - 0.5) * 0.5 + Math.abs(v - 0.5) < p * 0.75 ? 1 : 0;
          break;
        case 'reveal':
          mix = Math.hypot(u - 0.5, v - 0.5) < p * Math.SQRT1_2 ? 1 : 0;
          break;
        case 'tile':
          mix = Math.max(fract(u * 8), fract(v * 6)) < Math.sqrt(p) ? 1 : 0;
          break;
        case 'collage': {
          const delay = fract(
            Math.sin(Math.floor(u * 6) * 17 + Math.floor(v * 4) * 31) * 43758.5453
          );
          mix = smooth((p - delay * 0.65) / 0.35);
          break;
        }
        case 'burn': {
          const noise = fract(
            Math.sin(Math.floor(u * 80) * 17 + Math.floor(v * 50) * 31) * 43758.5453
          );
          const edge = p * 1.2 - u - noise * 0.2;
          mix = smooth(edge / 0.06);
          light = Math.max(0, 1 - Math.abs(edge) / 0.04) * 0.7;
          break;
        }
        case 'page-turn':
          mix = smooth((p * 2 - u - v + 0.03) / 0.06);
          light = Math.max(0, 1 - Math.abs(p * 2 - u - v) / 0.06) * 0.3;
          break;
        case 'pixelate': {
          const cell = Math.ceil(20 * Math.min(p, 1 - p)) / 200;
          au = bu = (Math.floor(u / cell) + 0.5) * cell;
          av = bv = (Math.floor(v / (cell * 2)) + 0.5) * cell * 2;
          break;
        }
        case 'zoom-in':
          au = (u - 0.5) / (1 + 3 * p ** 3) + 0.5;
          av = (v - 0.5) / (1 + 3 * p ** 3) + 0.5;
          mix = smooth((p - 0.8) / 0.2);
          break;
        case 'zoom-out':
          bu = (u - 0.5) / (1 + 3 * (1 - p) ** 3) + 0.5;
          bv = (v - 0.5) / (1 + 3 * (1 - p) ** 3) + 0.5;
          mix = smooth(p / 0.2);
          break;
        case 'glitch':
          au += Math.sin(Math.floor(v * 24) * 13 + Math.floor(p * 20)) * mid * 0.08;
          bu -= au - u;
          mix = clamp(p + Math.sin(v * 90 + p * 30) * mid * 0.2);
          break;
        case 'spin': {
          const angle = p * Math.PI * 2,
            cos = Math.cos(angle),
            sin = Math.sin(angle);
          au = (u - 0.5) * cos - (v - 0.5) * sin + 0.5;
          av = (u - 0.5) * sin + (v - 0.5) * cos + 0.5;
          break;
        }
        case 'cube':
          au = u / Math.max(0.001, 1 - e);
          bu = (u - (1 - e)) / Math.max(0.001, e);
          mix = u >= 1 - e ? 1 : 0;
          break;
        case 'exchange':
          au = (u - 0.5 + e) / (1 - mid * 0.4) + 0.5;
          bu = (u - 0.5 - (1 - e)) / (1 - mid * 0.4) + 0.5;
          break;
        case 'flicker':
          mix = clamp(p + Math.sin(Math.floor(p * 18) * 7) * mid * 0.45);
          break;
        case 'bloom':
          light = mid * 0.6;
          break;
        case 'mask':
          mix = mask ? mask[(y * width + x) * 4] / 255 : p;
          break;
      }
      const index = (y * width + x) * 4;
      const sample = (source: Uint8Array, sx: number, sy: number, channel: number) => {
        if (sx < 0 || sx >= 1 || sy < 0 || sy >= 1) return 0;
        return source[
          (Math.min(height - 1, Math.floor(sy * height)) * width +
            Math.min(width - 1, Math.floor(sx * width))) *
            4 +
            channel
        ];
      };
      const alphaA = sample(a, au, av, 3) / 255,
        alphaB = sample(b, bu, bv, 3) / 255;
      const alpha = alphaA * (1 - mix) + alphaB * mix;
      out[index + 3] = Math.round(alpha * 255);
      for (let channel = 0; channel < 3; channel++) {
        let ca = sample(a, au, av, channel),
          cb = sample(b, bu, bv, channel);
        if (effect === 'cross-blur') {
          const r = mid * 0.012;
          ca =
            (ca +
              sample(a, au + r, av, channel) +
              sample(a, au - r, av, channel) +
              sample(a, au, av + r, channel) +
              sample(a, au, av - r, channel)) /
            5;
          cb =
            (cb +
              sample(b, bu + r, bv, channel) +
              sample(b, bu - r, bv, channel) +
              sample(b, bu, bv + r, channel) +
              sample(b, bu, bv - r, channel)) /
            5;
        }
        let color = alpha ? (ca * alphaA * (1 - mix) + cb * alphaB * mix) / alpha : 0;
        if (effect === 'fade-black') color *= 1 - light;
        else if (light) color += (255 - color) * light;
        out[index + channel] = Math.round(color);
      }
    }
  return out;
}
