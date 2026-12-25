// Rubicon Photo Studio — zero-dependency local photo inspection, non-destructive editing,
// before/after comparison, and batch processing powered by ffmpeg/ffprobe.
// Never touches Rubicon's private library database or port 8420 when used standalone via CLI or MCP.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveBinary } from './ffmpeg.ts';
import { orientationFilter } from './media/photos.ts';
import { readPhotoMeta } from './photo-meta.ts';

export const PHOTO_PRESETS = [
  'none',
  'bw',
  'sepia',
  'cinematic',
  'vivid',
  'matte',
  'warm',
  'cool',
  'dramatic',
  'vintage',
] as const;
export type PhotoPreset = (typeof PHOTO_PRESETS)[number];

export type PhotoOutputFormat = 'png' | 'jpeg' | 'webp' | 'avif';

export interface PhotoCrop {
  left: number;
  top: number;
  width: number;
  height: number;
  /** When true, left/top/width/height are normalized fractions in 0..1 of the upright image. */
  normalized?: boolean;
}

export interface PhotoResize {
  width?: number;
  height?: number;
  /** 'inside' (default, preserve aspect within box), 'cover' (crop to exact WxH), 'fill' (exact WxH), 'pad' (letterbox). */
  fit?: 'inside' | 'cover' | 'fill' | 'pad';
  padColor?: string;
}

export interface PhotoTextOverlay {
  text: string;
  position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center';
  x?: number;
  y?: number;
  size?: number;
  color?: string;
  opacity?: number;
  boxColor?: string;
}

export interface PhotoEditRecipe {
  /** Apply EXIF auto-orientation before edits (default true). */
  autoOrient?: boolean;
  crop?: PhotoCrop;
  /** Flip horizontally (mirror). */
  flipX?: boolean;
  /** Flip vertically. */
  flipY?: boolean;
  /** Clockwise rotation in degrees (90/180/270 exact lossless transpose, or arbitrary straighten angle -180..180). */
  rotate?: number;
  /** Background color for arbitrary-angle rotation corners (hex, default '#000000'). */
  rotateFill?: string;
  resize?: PhotoResize;
  /** Exposure in EV (-2..2). */
  exposure?: number;
  /** Brightness (-100..100). */
  brightness?: number;
  /** Contrast (-100..100). */
  contrast?: number;
  /** Saturation (-100..100). */
  saturation?: number;
  /** Gamma (0.2..3.0, default 1.0). */
  gamma?: number;
  /** Color temperature (-100 cool .. +100 warm). */
  temperature?: number;
  /** Color tint (-100 green .. +100 magenta). */
  tint?: number;
  /** Highlights lift/pull (-100..100). */
  highlights?: number;
  /** Shadows lift/pull (-100..100). */
  shadows?: number;
  /** Hue shift in degrees (-180..180). */
  hue?: number;
  /** Automatic contrast/histogram normalization. */
  autoLevels?: boolean;
  /** Unsharp-mask sharpen strength (0..100). */
  sharpen?: number;
  /** Gaussian blur radius (0..50). */
  blur?: number;
  /** Noise reduction strength (0..100). */
  denoise?: number;
  /** Vignette strength (0..100). */
  vignette?: number;
  /** Artistic filter preset. */
  preset?: PhotoPreset;
  /** Optional border frame around the image. */
  border?: { width: number; color?: string };
  /** Optional text / watermark overlay. */
  text?: PhotoTextOverlay;
  /** Output format (inferred from outputPath extension if omitted, else 'png'). */
  format?: PhotoOutputFormat;
  /** Encoding quality 1..100 for lossy formats (default 92). */
  quality?: number;
}

export interface PhotoEditOptions extends PhotoEditRecipe {
  /** Path to source photo file. */
  inputPath: string;
  /** Output file path. Defaults to a temp file; never overwrites inputPath unless overwrite: true. */
  outputPath?: string;
  /** Allow writing over an existing outputPath (default false for safety). */
  overwrite?: boolean;
  /** Include a bounded inline preview payload (for MCP image responses). */
  includePreview?: boolean;
  /** Max longest pixel side for inline preview (default 1024). */
  previewMaxSize?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface PhotoInspectResult {
  path: string;
  format: string;
  bytes: number;
  width: number;
  height: number;
  /** Dimensions after applying EXIF orientation. */
  displayWidth: number;
  displayHeight: number;
  orientation: number;
  aspectRatio: number;
  pixelFormat?: string;
  takenAt?: string;
  camera?: string;
}

export interface PhotoInlinePreview {
  width: number;
  height: number;
  bytes: number;
  mimeType: 'image/png' | 'image/jpeg';
  base64: string;
}

export interface PhotoEditResult {
  ok: true;
  inputPath: string;
  outputPath: string;
  format: PhotoOutputFormat;
  mimeType: string;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  bytes: number;
  filtersApplied: string[];
  elapsedMs: number;
  preview?: PhotoInlinePreview;
}

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function sanitizeHex(raw: string | undefined, fallback = '0x000000'): string {
  if (!raw) return fallback;
  const m = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(m)) return `0x${m}`;
  if (/^[0-9a-fA-F]{3}$/.test(m)) return `0x${m[0]}${m[0]}${m[1]}${m[1]}${m[2]}${m[2]}`;
  return fallback;
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%')
    .replace(/\n/g, ' ');
}

function spawnBin(bin: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return reject(new Error(`${path.basename(bin)} timed out after ${timeoutMs} ms.`));
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function resolveFfmpeg(configured = ''): string {
  const bin = resolveBinary(configured, 'ffmpeg');
  if (!bin) throw new Error('ffmpeg is required for photo editing but was not found on PATH.');
  return bin;
}

function resolveFfprobe(configured = ''): string {
  const bin = resolveBinary(configured, 'ffprobe');
  if (!bin) throw new Error('ffprobe is required for photo inspection but was not found on PATH.');
  return bin;
}

export function inferPhotoFormat(outputPath?: string, explicit?: PhotoOutputFormat): PhotoOutputFormat {
  if (explicit) return explicit;
  if (outputPath) {
    const ext = path.extname(outputPath).slice(1).toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
    if (ext === 'webp') return 'webp';
    if (ext === 'avif') return 'avif';
    if (ext === 'png') return 'png';
  }
  return 'png';
}

export function mimeForPhotoFormat(fmt: PhotoOutputFormat): string {
  return fmt === 'jpeg' ? 'image/jpeg' : fmt === 'webp' ? 'image/webp' : fmt === 'avif' ? 'image/avif' : 'image/png';
}

/** Inspect a local photo file for exact dimensions, EXIF orientation, format, and size. */
export async function inspectPhotoFile(
  filePath: string,
  opts: { ffprobePath?: string } = {},
): Promise<PhotoInspectResult> {
  const abs = path.resolve(filePath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`Photo file not found: ${abs}`);
  }
  if (!stat.isFile()) throw new Error(`Not a regular file: ${abs}`);

  const meta = await readPhotoMeta(abs).catch(() => null);
  const orientation = meta?.orientation ?? 1;
  let width = meta?.width ?? 0;
  let height = meta?.height ?? 0;
  let pixelFormat: string | undefined;

  try {
    const ffprobe = resolveFfprobe(opts.ffprobePath);
    const res = await spawnBin(ffprobe, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,pix_fmt',
      '-of', 'json', abs,
    ]);
    if (res.code === 0) {
      const parsed = JSON.parse(res.stdout) as { streams?: { width?: number; height?: number; pix_fmt?: string }[] };
      const s = parsed.streams?.[0];
      if (s?.width && s?.height) {
        width = s.width;
        height = s.height;
      }
      if (s?.pix_fmt) pixelFormat = s.pix_fmt;
    }
  } catch {
    // fallback to header meta
  }

  if (!width || !height) throw new Error(`Could not determine image dimensions for: ${abs}`);
  const swapped = orientation >= 5 && orientation <= 8;
  const displayWidth = swapped ? height : width;
  const displayHeight = swapped ? width : height;
  const format = path.extname(abs).slice(1).toLowerCase() || 'unknown';

  return {
    path: abs,
    format,
    bytes: stat.size,
    width,
    height,
    displayWidth,
    displayHeight,
    orientation,
    aspectRatio: Number((displayWidth / displayHeight).toFixed(4)),
    ...(pixelFormat ? { pixelFormat } : {}),
    ...(meta?.takenAt ? { takenAt: new Date(meta.takenAt).toISOString() } : {}),
    ...(meta?.camera ? { camera: meta.camera } : {}),
  };
}

/** Build the ordered ffmpeg video filter chain for a PhotoEditRecipe. */
export function buildPhotoFilterChain(
  recipe: PhotoEditRecipe,
  info: { displayWidth: number; displayHeight: number; orientation: number },
): string[] {
  const filters: string[] = [];

  // 1. Auto EXIF orientation
  if (recipe.autoOrient !== false && info.orientation > 1) {
    filters.push(...orientationFilter(info.orientation));
  }

  // 2. Crop (in upright display pixel space)
  let curW = info.displayWidth;
  let curH = info.displayHeight;
  if (recipe.crop) {
    const c = recipe.crop;
    const rawL = c.normalized ? Math.round(clamp(c.left, 0, 1, 0) * curW) : Math.round(c.left);
    const rawT = c.normalized ? Math.round(clamp(c.top, 0, 1, 0) * curH) : Math.round(c.top);
    const rawW = c.normalized ? Math.round(clamp(c.width, 0.001, 1, 1) * curW) : Math.round(c.width);
    const rawH = c.normalized ? Math.round(clamp(c.height, 0.001, 1, 1) * curH) : Math.round(c.height);
    const left = Math.max(0, Math.min(curW - 1, rawL));
    const top = Math.max(0, Math.min(curH - 1, rawT));
    const width = Math.max(1, Math.min(curW - left, rawW));
    const height = Math.max(1, Math.min(curH - top, rawH));
    filters.push(`crop=${width}:${height}:${left}:${top}`);
    curW = width;
    curH = height;
  }

  // 3. Flip
  if (recipe.flipX) filters.push('hflip');
  if (recipe.flipY) filters.push('vflip');

  // 4. Rotate (exact 90/180/270 or arbitrary straighten angle)
  if (recipe.rotate !== undefined && recipe.rotate !== 0) {
    const norm = ((recipe.rotate % 360) + 360) % 360;
    if (norm === 90) {
      filters.push('transpose=1');
      [curW, curH] = [curH, curW];
    } else if (norm === 180) {
      filters.push('hflip', 'vflip');
    } else if (norm === 270) {
      filters.push('transpose=2');
      [curW, curH] = [curH, curW];
    } else if (norm !== 0) {
      const rad = (recipe.rotate * Math.PI) / 180;
      const fill = sanitizeHex(recipe.rotateFill, '0x000000');
      filters.push(`rotate=${rad.toFixed(6)}:ow=rotw(${rad.toFixed(6)}):oh=roth(${rad.toFixed(6)}):fillcolor=${fill}`);
    }
  }

  // 5. Resize
  if (recipe.resize && (recipe.resize.width || recipe.resize.height)) {
    const rw = recipe.resize.width ? Math.round(clamp(recipe.resize.width, 1, 16384, curW)) : undefined;
    const rh = recipe.resize.height ? Math.round(clamp(recipe.resize.height, 1, 16384, curH)) : undefined;
    const fit = recipe.resize.fit ?? 'inside';
    if (rw && rh) {
      if (fit === 'fill') {
        filters.push(`scale=${rw}:${rh}:flags=lanczos`);
      } else if (fit === 'cover') {
        filters.push(`scale=${rw}:${rh}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${rw}:${rh}`);
      } else if (fit === 'pad') {
        const pad = sanitizeHex(recipe.resize.padColor, '0x000000');
        filters.push(`scale=${rw}:${rh}:force_original_aspect_ratio=decrease:flags=lanczos`, `pad=${rw}:${rh}:(ow-iw)/2:(oh-ih)/2:color=${pad}`);
      } else {
        filters.push(`scale=${rw}:${rh}:force_original_aspect_ratio=decrease:flags=lanczos`);
      }
    } else if (rw) {
      filters.push(`scale=${rw}:-2:flags=lanczos`);
    } else if (rh) {
      filters.push(`scale=-2:${rh}:flags=lanczos`);
    }
  }

  // 6. Exposure / Brightness / Contrast / Saturation / Gamma
  const exp = clamp(recipe.exposure, -2, 2, 0);
  const bright = clamp(recipe.brightness, -100, 100, 0);
  const contrast = clamp(recipe.contrast, -100, 100, 0);
  const sat = clamp(recipe.saturation, -100, 100, 0);
  const gamma = clamp(recipe.gamma, 0.2, 3.0, 1.0);
  if (exp !== 0) {
    filters.push(`exposure=exposure=${exp.toFixed(3)}`);
  }
  if (bright !== 0 || contrast !== 0 || sat !== 0 || gamma !== 1.0) {
    const eqArgs: string[] = [];
    if (bright !== 0) eqArgs.push(`brightness=${(bright / 150).toFixed(3)}`);
    if (contrast !== 0) eqArgs.push(`contrast=${(1 + contrast / 100).toFixed(3)}`);
    if (sat !== 0) eqArgs.push(`saturation=${Math.max(0, 1 + sat / 100).toFixed(3)}`);
    if (gamma !== 1.0) eqArgs.push(`gamma=${gamma.toFixed(3)}`);
    filters.push(`eq=${eqArgs.join(':')}`);
  }

  // 7. Temperature & Tint (colorbalance)
  const temp = clamp(recipe.temperature, -100, 100, 0);
  const tint = clamp(recipe.tint, -100, 100, 0);
  if (temp !== 0 || tint !== 0) {
    const t = temp / 250; // -0.4..0.4
    const g = -tint / 250;
    filters.push(`colorbalance=rm=${t.toFixed(3)}:bm=${(-t).toFixed(3)}:gm=${g.toFixed(3)}:rh=${(t * 0.5).toFixed(3)}:bh=${(-t * 0.5).toFixed(3)}`);
  }

  // 8. Highlights & Shadows (curves)
  const hi = clamp(recipe.highlights, -100, 100, 0);
  const sh = clamp(recipe.shadows, -100, 100, 0);
  if (hi !== 0 || sh !== 0) {
    const sPt = clamp(0.25 + (sh / 100) * 0.16, 0.05, 0.45, 0.25);
    const hPt = clamp(0.75 + (hi / 100) * 0.16, 0.55, 0.95, 0.75);
    filters.push(`curves=all='0/0 0.25/${sPt.toFixed(3)} 0.5/0.5 0.75/${hPt.toFixed(3)} 1/1'`);
  }

  // 9. Hue shift
  const hue = clamp(recipe.hue, -180, 180, 0);
  if (hue !== 0) {
    filters.push(`hue=h=${hue.toFixed(2)}`);
  }

  // 10. Auto-levels
  if (recipe.autoLevels) {
    filters.push('normalize=blackpt=black:whitept=white:smoothing=0:independence=0.1');
  }

  // 11. Artistic presets
  switch (recipe.preset) {
    case 'bw':
      filters.push('hue=s=0', 'eq=contrast=1.12');
      break;
    case 'sepia':
      filters.push('colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131');
      break;
    case 'cinematic':
      filters.push('eq=contrast=1.14:saturation=0.92', 'colorbalance=rs=-0.06:bs=0.08:rh=0.06:bh=-0.04');
      break;
    case 'vivid':
      filters.push('eq=contrast=1.12:saturation=1.32:brightness=0.02');
      break;
    case 'matte':
      filters.push("curves=all='0/0.07 0.25/0.27 0.75/0.76 1/0.94'", 'eq=saturation=0.88');
      break;
    case 'warm':
      filters.push('colorbalance=rm=0.10:gm=0.02:bm=-0.10:rh=0.08:bh=-0.06', 'eq=saturation=1.08');
      break;
    case 'cool':
      filters.push('colorbalance=rm=-0.08:gm=0.01:bm=0.12:rh=-0.04:bh=0.06');
      break;
    case 'dramatic':
      filters.push('eq=contrast=1.28:saturation=0.82:brightness=-0.03', 'vignette=PI/4.5');
      break;
    case 'vintage':
      filters.push("curves=all='0/0.06 0.5/0.52 1/0.93'", 'colorbalance=rs=0.06:gs=0.02:bs=-0.04:rh=0.08:bh=-0.08', 'eq=saturation=0.82');
      break;
    default:
      break;
  }

  // 12. Denoise / Blur / Sharpen
  const denoise = clamp(recipe.denoise, 0, 100, 0);
  if (denoise > 0) {
    const s = (denoise / 100) * 6;
    filters.push(`hqdn3d=${s.toFixed(2)}:${(s * 0.75).toFixed(2)}:0:0`);
  }
  const blur = clamp(recipe.blur, 0, 50, 0);
  if (blur > 0) {
    filters.push(`gblur=sigma=${blur.toFixed(2)}`);
  }
  const sharpen = clamp(recipe.sharpen, 0, 100, 0);
  if (sharpen > 0) {
    const amt = (sharpen / 100) * 2.0;
    filters.push(`unsharp=5:5:${amt.toFixed(2)}:5:5:0.0`);
  }

  // 13. Vignette
  const vig = clamp(recipe.vignette, 0, 100, 0);
  if (vig > 0) {
    const angle = (0.18 + (vig / 100) * 0.9).toFixed(3);
    filters.push(`vignette=angle=${angle}`);
  }

  // 14. Border
  if (recipe.border && recipe.border.width > 0) {
    const bw = Math.round(clamp(recipe.border.width, 1, 500, 16));
    const col = sanitizeHex(recipe.border.color, '0xffffff');
    filters.push(`pad=iw+${bw * 2}:ih+${bw * 2}:${bw}:${bw}:color=${col}`);
  }

  // 15. Text / Watermark overlay
  if (recipe.text?.text?.trim()) {
    const t = recipe.text;
    const size = Math.round(clamp(t.size, 8, 256, 36));
    const alpha = clamp(t.opacity, 0.05, 1, 0.92);
    const col = sanitizeHex(t.color, '0xffffff');
    let xExpr = '24';
    let yExpr = '24';
    if (t.x !== undefined && t.y !== undefined) {
      xExpr = String(Math.round(t.x));
      yExpr = String(Math.round(t.y));
    } else {
      switch (t.position ?? 'bottom-right') {
        case 'top-left': xExpr = '24'; yExpr = '24'; break;
        case 'top-right': xExpr = 'w-tw-24'; yExpr = '24'; break;
        case 'bottom-left': xExpr = '24'; yExpr = 'h-th-24'; break;
        case 'center': xExpr = '(w-tw)/2'; yExpr = '(h-th)/2'; break;
        default: xExpr = 'w-tw-24'; yExpr = 'h-th-24'; break;
      }
    }
    const parts = [
      `text='${escapeDrawtext(t.text.trim())}'`,
      `fontsize=${size}`,
      `fontcolor=${col}@${alpha.toFixed(2)}`,
      `x=${xExpr}`,
      `y=${yExpr}`,
      'shadowcolor=0x000000@0.6',
      'shadowx=2',
      'shadowy=2',
    ];
    if (t.boxColor) {
      parts.push('box=1', `boxcolor=${sanitizeHex(t.boxColor, '0x000000')}@0.55`, 'boxborderw=10');
    }
    filters.push(`drawtext=${parts.join(':')}`);
  }

  return filters;
}

function encodeArgsForFormat(format: PhotoOutputFormat, quality: number): string[] {
  const q = Math.round(clamp(quality, 1, 100, 92));
  if (format === 'jpeg') {
    // ffmpeg mjpeg qscale: 2 (best) .. 31 (lowest)
    const qv = Math.max(2, Math.min(31, Math.round(31 - ((q / 100) * 29))));
    return ['-c:v', 'mjpeg', '-q:v', String(qv), '-pix_fmt', 'yuvj420p'];
  }
  if (format === 'webp') {
    return ['-c:v', 'libwebp', '-quality', String(q), '-lossless', q >= 100 ? '1' : '0'];
  }
  if (format === 'avif') {
    const crf = Math.max(0, Math.min(63, Math.round(63 - (q / 100) * 53)));
    return ['-c:v', 'libaom-av1', '-still-picture', '1', '-crf', String(crf), '-b:v', '0'];
  }
  return ['-c:v', 'png'];
}

/** Generate a bounded inline preview (base64 JPEG) for MCP agents to visually verify images. */
export async function createPhotoPreview(
  imagePath: string,
  maxSize = 1280,
  opts: { ffmpegPath?: string; ffprobePath?: string } = {},
): Promise<PhotoInlinePreview> {
  const ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
  const ffprobeBin = resolveFfprobe(opts.ffprobePath);
  return makeInlinePreview(imagePath, clamp(maxSize, 128, 2048, 1280), ffmpegBin, ffprobeBin);
}

/** Generate a bounded inline preview (base64 JPEG/PNG) for MCP agents to visually verify edits. */
async function makeInlinePreview(
  imagePath: string,
  maxSize: number,
  ffmpegBin: string,
  ffprobeBin: string,
): Promise<PhotoInlinePreview> {
  const tmp = path.join(os.tmpdir(), `rubicon-photo-preview-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  try {
    const scale = `scale='if(gte(iw,ih),min(iw,${maxSize}),-2)':'if(gte(iw,ih),-2,min(ih,${maxSize}))'`;
    const res = await spawnBin(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', imagePath,
      '-vf', scale,
      '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '4',
      tmp,
    ]);
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'Preview encoding failed.');
    const buf = fs.readFileSync(tmp);
    const meta = await inspectPhotoFile(tmp, { ffprobePath: ffprobeBin });
    return {
      width: meta.displayWidth,
      height: meta.displayHeight,
      bytes: buf.length,
      mimeType: 'image/jpeg',
      base64: buf.toString('base64'),
    };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Apply a PhotoEditRecipe to a local image file and save to a new output file. */
export async function editPhotoFile(opts: PhotoEditOptions): Promise<PhotoEditResult> {
  const t0 = performance.now();
  const inputPath = path.resolve(opts.inputPath);
  const info = await inspectPhotoFile(inputPath, { ffprobePath: opts.ffprobePath });
  const format = inferPhotoFormat(opts.outputPath, opts.format);
  const ext = format === 'jpeg' ? 'jpg' : format;
  const outputPath = opts.outputPath
    ? path.resolve(opts.outputPath)
    : path.join(os.tmpdir(), `rubicon-photo-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);

  if (!opts.overwrite && fs.existsSync(outputPath)) {
    throw new Error(`Output file already exists (pass overwrite: true or choose a new path): ${outputPath}`);
  }
  if (!opts.overwrite && path.resolve(outputPath) === inputPath) {
    throw new Error('Refusing to overwrite the original photo without overwrite: true.');
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
  const ffprobeBin = resolveFfprobe(opts.ffprobePath);
  const filters = buildPhotoFilterChain(opts, info);

  // Write via a temp sibling file so failures never corrupt an existing file.
  const tmpOut = path.join(path.dirname(outputPath), `.rubicon-tmp-${process.pid}-${Date.now()}.${ext}`);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath];
  if (filters.length) args.push('-vf', filters.join(','));
  args.push('-frames:v', '1', ...encodeArgsForFormat(format, opts.quality ?? 92), tmpOut);

  try {
    const res = await spawnBin(ffmpegBin, args);
    if (res.code !== 0 || !fs.existsSync(tmpOut)) {
      throw new Error(`Photo edit failed: ${res.stderr.trim() || `ffmpeg exited ${res.code}`}`);
    }
    fs.renameSync(tmpOut, outputPath);
  } catch (err) {
    fs.rmSync(tmpOut, { force: true });
    throw err;
  }

  const outInfo = await inspectPhotoFile(outputPath, { ffprobePath: ffprobeBin });
  const preview = opts.includePreview
    ? await makeInlinePreview(outputPath, clamp(opts.previewMaxSize, 128, 2048, 1024), ffmpegBin, ffprobeBin)
    : undefined;

  return {
    ok: true,
    inputPath,
    outputPath,
    format,
    mimeType: mimeForPhotoFormat(format),
    sourceWidth: info.displayWidth,
    sourceHeight: info.displayHeight,
    width: outInfo.displayWidth,
    height: outInfo.displayHeight,
    bytes: outInfo.bytes,
    filtersApplied: filters,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    ...(preview ? { preview } : {}),
  };
}

/** Generate a side-by-side Before | After comparison sheet so agents and humans can verify edits. */
export async function comparePhotoFiles(opts: {
  beforePath: string;
  afterPath: string;
  outputPath?: string;
  height?: number;
  includePreview?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
}): Promise<{
  ok: true;
  beforePath: string;
  afterPath: string;
  outputPath: string;
  width: number;
  height: number;
  bytes: number;
  preview?: PhotoInlinePreview;
}> {
  const beforePath = path.resolve(opts.beforePath);
  const afterPath = path.resolve(opts.afterPath);
  if (!fs.existsSync(beforePath)) throw new Error(`Before photo not found: ${beforePath}`);
  if (!fs.existsSync(afterPath)) throw new Error(`After photo not found: ${afterPath}`);

  const h = Math.round(clamp(opts.height, 128, 2048, 720));
  const outputPath = opts.outputPath
    ? path.resolve(opts.outputPath)
    : path.join(os.tmpdir(), `rubicon-compare-${Date.now()}.jpg`);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const ffmpegBin = resolveFfmpeg(opts.ffmpegPath);
  const ffprobeBin = resolveFfprobe(opts.ffprobePath);
  const filter = [
    `[0:v]scale=-2:${h}:flags=lanczos,pad=iw+8:ih:0:0:color=0x16181f[left]`,
    `[1:v]scale=-2:${h}:flags=lanczos[right]`,
    '[left][right]hstack=inputs=2[out]',
  ].join(';');

  const res = await spawnBin(ffmpegBin, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', beforePath, '-i', afterPath,
    '-filter_complex', filter, '-map', '[out]',
    '-frames:v', '1', '-q:v', '3',
    outputPath,
  ]);
  if (res.code !== 0 || !fs.existsSync(outputPath)) {
    throw new Error(`Compare failed: ${res.stderr.trim() || `ffmpeg exited ${res.code}`}`);
  }
  const meta = await inspectPhotoFile(outputPath, { ffprobePath: ffprobeBin });
  const preview = opts.includePreview
    ? await makeInlinePreview(outputPath, 1280, ffmpegBin, ffprobeBin)
    : undefined;

  return {
    ok: true,
    beforePath,
    afterPath,
    outputPath,
    width: meta.displayWidth,
    height: meta.displayHeight,
    bytes: meta.bytes,
    ...(preview ? { preview } : {}),
  };
}

/** Apply the same edit recipe across multiple local photo files into an output directory. */
export async function batchEditPhotos(opts: {
  files: string[];
  recipe: PhotoEditRecipe;
  outputDir: string;
  suffix?: string;
  overwrite?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
}): Promise<{ ok: boolean; succeeded: PhotoEditResult[]; failed: { file: string; error: string }[] }> {
  const outDir = path.resolve(opts.outputDir);
  fs.mkdirSync(outDir, { recursive: true });
  const format = opts.recipe.format ?? 'png';
  const ext = format === 'jpeg' ? 'jpg' : format;
  const suffix = opts.suffix ?? '-edited';
  const succeeded: PhotoEditResult[] = [];
  const failed: { file: string; error: string }[] = [];

  for (const file of opts.files) {
    const base = path.basename(file, path.extname(file));
    const outputPath = path.join(outDir, `${base}${suffix}.${ext}`);
    try {
      const res = await editPhotoFile({
        ...opts.recipe,
        inputPath: file,
        outputPath,
        overwrite: opts.overwrite,
        ffmpegPath: opts.ffmpegPath,
        ffprobePath: opts.ffprobePath,
      });
      succeeded.push(res);
    } catch (err) {
      failed.push({ file: path.resolve(file), error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { ok: failed.length === 0, succeeded, failed };
}
