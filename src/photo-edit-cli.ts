// Rubicon Photo Studio CLI — fast local photo inspection, editing, comparison, and batch processing.
// Run via `npm run photo -- <command> ...` or `node src/photo-edit-cli.ts <command> ...`.
// Never touches Rubicon's private media library or port 8420.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  batchEditPhotos,
  comparePhotoFiles,
  editPhotoFile,
  inspectPhotoFile,
  PHOTO_PRESETS,
  type PhotoEditRecipe,
  type PhotoOutputFormat,
  type PhotoPreset,
} from './photo-edit.ts';

const USAGE = `Rubicon Photo Studio CLI (local non-destructive photo editing)

Usage:
  npm run photo -- inspect <input>
  npm run photo -- edit <input> --out <output> [options]
  npm run photo -- compare <before> <after> --out <compare.jpg> [--height 720]
  npm run photo -- batch <file1> <file2> ... --out-dir <dir> [options]

Edit options:
  --crop left,top,width,height       Pixel crop (or add --crop-norm for 0..1 fractions)
  --rotate <deg>                     90, 180, 270, or any straighten angle (-180..180)
  --flip-x  --flip-y                 Mirror horizontally / vertically
  --width <px>  --height <px>        Resize (with --fit inside|cover|fill|pad)
  --exposure <-2..2>                 Exposure in EV
  --brightness <-100..100>           Brightness adjustment
  --contrast <-100..100>             Contrast adjustment
  --saturation <-100..100>           Saturation adjustment
  --gamma <0.2..3.0>                 Gamma curve
  --temperature <-100..100>          Cool (-) to Warm (+)
  --tint <-100..100>                 Green (-) to Magenta (+)
  --highlights <-100..100>           Highlights adjustment
  --shadows <-100..100>              Shadows adjustment
  --hue <-180..180>                  Hue shift in degrees
  --auto-levels                      Normalize black/white levels
  --sharpen <0..100>                 Sharpen strength
  --blur <0..50>                     Gaussian blur sigma
  --denoise <0..100>                 Noise reduction
  --vignette <0..100>                Vignette strength
  --preset <name>                    ${PHOTO_PRESETS.join('|')}
  --text "..." [--text-pos bottom-right] [--text-size 36] [--text-color #ffffff]
  --border <px> [--border-color #ffffff]
  --format png|jpeg|webp|avif  --quality <1..100>  --overwrite
`;

const BOOLEAN_FLAGS = new Set(['help', 'crop-norm', 'flip-x', 'flip-y', 'auto-levels', 'overwrite']);

export function parseFlags(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === '-h') {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const v = flags[key];
  if (typeof v !== 'string') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric flag --${key}=${v}`);
  return n;
}

function recipeFromFlags(flags: Record<string, string | boolean>): PhotoEditRecipe {
  const recipe: PhotoEditRecipe = {};
  if (typeof flags.crop === 'string') {
    const parts = flags.crop.split(',').map((s) => Number(s.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error('Invalid --crop. Expected left,top,width,height');
    }
    recipe.crop = { left: parts[0], top: parts[1], width: parts[2], height: parts[3], normalized: Boolean(flags['crop-norm']) };
  }
  if (flags['flip-x']) recipe.flipX = true;
  if (flags['flip-y']) recipe.flipY = true;
  if (flags.rotate !== undefined) recipe.rotate = numFlag(flags, 'rotate');
  if (flags.width !== undefined || flags.height !== undefined) {
    const fit = typeof flags.fit === 'string' ? flags.fit : 'inside';
    recipe.resize = {
      width: numFlag(flags, 'width'),
      height: numFlag(flags, 'height'),
      fit: (fit === 'cover' || fit === 'fill' || fit === 'pad') ? fit : 'inside',
    };
  }
  if (flags.exposure !== undefined) recipe.exposure = numFlag(flags, 'exposure');
  if (flags.brightness !== undefined) recipe.brightness = numFlag(flags, 'brightness');
  if (flags.contrast !== undefined) recipe.contrast = numFlag(flags, 'contrast');
  if (flags.saturation !== undefined) recipe.saturation = numFlag(flags, 'saturation');
  if (flags.gamma !== undefined) recipe.gamma = numFlag(flags, 'gamma');
  if (flags.temperature !== undefined) recipe.temperature = numFlag(flags, 'temperature');
  if (flags.tint !== undefined) recipe.tint = numFlag(flags, 'tint');
  if (flags.highlights !== undefined) recipe.highlights = numFlag(flags, 'highlights');
  if (flags.shadows !== undefined) recipe.shadows = numFlag(flags, 'shadows');
  if (flags.hue !== undefined) recipe.hue = numFlag(flags, 'hue');
  if (flags['auto-levels']) recipe.autoLevels = true;
  if (flags.sharpen !== undefined) recipe.sharpen = numFlag(flags, 'sharpen');
  if (flags.blur !== undefined) recipe.blur = numFlag(flags, 'blur');
  if (flags.denoise !== undefined) recipe.denoise = numFlag(flags, 'denoise');
  if (flags.vignette !== undefined) recipe.vignette = numFlag(flags, 'vignette');
  if (typeof flags.preset === 'string') {
    if (!PHOTO_PRESETS.includes(flags.preset as PhotoPreset)) {
      throw new Error(`Unknown --preset "${flags.preset}". Choose from: ${PHOTO_PRESETS.join(', ')}`);
    }
    recipe.preset = flags.preset as PhotoPreset;
  }
  if (flags.border !== undefined) {
    recipe.border = {
      width: numFlag(flags, 'border') ?? 16,
      color: typeof flags['border-color'] === 'string' ? flags['border-color'] : '#ffffff',
    };
  }
  if (typeof flags.text === 'string' && flags.text.trim()) {
    const pos = typeof flags['text-pos'] === 'string' ? flags['text-pos'] : 'bottom-right';
    recipe.text = {
      text: flags.text,
      position: (pos === 'top-left' || pos === 'top-right' || pos === 'bottom-left' || pos === 'center') ? pos : 'bottom-right',
      size: numFlag(flags, 'text-size'),
      color: typeof flags['text-color'] === 'string' ? flags['text-color'] : undefined,
      boxColor: typeof flags['text-box'] === 'string' ? flags['text-box'] : undefined,
    };
  }
  if (typeof flags.format === 'string') {
    const f = flags.format.toLowerCase();
    if (f !== 'png' && f !== 'jpeg' && f !== 'webp' && f !== 'avif') throw new Error(`Unsupported format "${f}".`);
    recipe.format = f as PhotoOutputFormat;
  }
  if (flags.quality !== undefined) recipe.quality = numFlag(flags, 'quality');
  return recipe;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(USAGE);
    return;
  }
  const { positional, flags } = parseFlags(rest);
  if (flags.help) {
    console.log(USAGE);
    return;
  }

  if (cmd === 'inspect') {
    const file = positional[0];
    if (!file) throw new Error('Missing input file: inspect <input>');
    const info = await inspectPhotoFile(file);
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (cmd === 'edit') {
    const file = positional[0];
    if (!file) throw new Error('Missing input file: edit <input> --out <output>');
    const recipe = recipeFromFlags(flags);
    const out = await editPhotoFile({
      ...recipe,
      inputPath: file,
      outputPath: typeof flags.out === 'string' ? flags.out : undefined,
      overwrite: Boolean(flags.overwrite),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'compare') {
    const [before, after] = positional;
    if (!before || !after) throw new Error('Usage: compare <before> <after> --out <compare.jpg>');
    const out = await comparePhotoFiles({
      beforePath: before,
      afterPath: after,
      outputPath: typeof flags.out === 'string' ? flags.out : undefined,
      height: numFlag(flags, 'height'),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'batch') {
    if (!positional.length) throw new Error('Provide one or more input files for batch.');
    const outDir = typeof flags['out-dir'] === 'string' ? flags['out-dir'] : '';
    if (!outDir) throw new Error('Provide --out-dir <dir> for batch.');
    const recipe = recipeFromFlags(flags);
    const res = await batchEditPhotos({
      files: positional,
      recipe,
      outputDir: outDir,
      suffix: typeof flags.suffix === 'string' ? flags.suffix : '-edited',
      overwrite: Boolean(flags.overwrite),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
