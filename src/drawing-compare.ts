// compare_3d_to_drawing: what the tool and `npm run render -- --drawing` take and give back. The work itself happens
// in the headless render page (web/drawing-compare.js, web/outline-geom.js).
import type { ModelAttachment, RenderedImage, ViewSpec } from './model-render.ts';
import fs from 'node:fs';
import path from 'node:path';

export type Polygon = [number, number][];
export interface DrawingCrop { left: number; top: number; width: number; height: number; normalized?: boolean }

export interface CompareDrawingOptions {
  /** The 3D model. */
  file: string;
  /** The picture: PNG, JPEG or WebP. */
  drawing: string;
  view?: ViewSpec;
  animation?: string | number;
  animationTime?: number;
  only?: string | string[];
  hide?: string | string[];
  attachments?: ModelAttachment[];
  scale?: number;
  frame?: number;
  viewLayer?: string;
  crop?: DrawingCrop;
  /** Areas of the picture to paint out (a weapon, text) and to count as figure, in pixels of the whole picture. */
  erase?: Polygon[];
  add?: Polygon[];
  /** `crop`, `erase` and `add` are fractions (0..1) of the picture instead of pixels. */
  normalized?: boolean;
  backgroundFrom?: 'auto' | 'alpha' | 'color';
  tolerance?: number;
  mirror?: boolean;
  pieces?: 'largest' | 'all';
  holes?: 'fill' | 'keep';
  align?: 'overlap' | 'center';
  height?: number;
  differences?: number;
  minDifference?: number;
  profile?: number;
  showPicture?: boolean;
  labels?: boolean;
  format?: 'png' | 'jpeg';
  outputPath?: string;
  includeData?: boolean;
  inlineMaxSize?: number;
}

interface Place { fraction: number; metres: number }

export interface DrawingDifference {
  /** Side of the picture, as seen by the viewer. */
  side: 'left' | 'right';
  wider: 'model' | 'drawing';
  /** How much further out the model reaches than the drawing: percent of the height, and metres on the model. */
  percent: number;
  metres: number;
  /** Where it is largest, and the stretch over which it is at least half as large, from the lowest point up. */
  at: Place;
  from: Place;
  to: Place;
  meanPercent: number;
  /** Distance of both edges from the model's middle, in metres; negative is left. */
  edges: { model: number; drawing: number };
}

export interface CompareDrawingResult {
  image: RenderedImage;
  view: string;
  /** Shared area divided by the area either shape covers: 1 is the same outline. */
  overlap: number;
  areas: { onlyModelPercent: number; onlyDrawingPercent: number; modelToDrawing: number };
  height: { model: number; pixels: number };
  widest: Record<'model' | 'drawing', { percent: number; metres: number }>;
  /** How far the drawing was moved sideways from having both shapes' middles on one line; positive is right. */
  shift: { align: 'overlap' | 'center'; percent: number; metres: number };
  differences: DrawingDifference[];
  moreDifferences?: number;
  profile?: Record<string, number>[];
  model: { file: string; format: string; scale: number; bounds: { width: number; height: number; depth: number }; animation: string | null; animationTime: number | null };
  drawing: {
    file: string;
    picture: { width: number; height: number };
    crop?: { left: number; top: number; width: number; height: number };
    figure: { left: number; top: number; width: number; height: number };
    mirrored: boolean;
    foundBy: 'alpha' | 'color';
    background?: { color: string; even: boolean; borderShare: number };
    coversPercent: number;
    pieces: number;
    holes: { found: number; treatedAs: 'solid' | 'holes' };
    /** False when `warnings` says the figure may not have been found correctly. */
    reliable: boolean;
  };
  warnings?: string[];
}

const NAMES = { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } as const;
const POLYGONS = {
  type: 'array',
  items: { type: 'array', minItems: 3, items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
} as const;

/** The MCP tool, without its annotations. */
export function drawingTool(views: readonly string[], attachments: object) {
  return {
    name: 'compare_3d_to_drawing',
    description:
      'Compare a 3D model with a figure in a PICTURE (concept art, sketch, photo: PNG, JPEG, WebP). Draws the posed model without perspective, takes the figure out of the picture, scales both to the same height and returns one image (solid black outlines side by side, then both on top of each other: grey = shared, blue = only model, orange = only drawing) plus numbers: overlap (shared area / total area) and the largest differences in width, each with side, height (fraction and metres) and amount (percent of height and metres). The picture\'s transparency decides what is figure; without any, the background is the area reached from the border in the border\'s colour. Read "warnings": they say when the figure was probably not found correctly. Then set crop, erase, tolerance, and look with show_picture. For two 3D models use compare_3d_models.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file.' },
        drawing: { type: 'string', description: 'Path to the picture (PNG, JPEG or WebP).' },
        view: {
          oneOf: [
            { type: 'string', enum: [...views] },
            { type: 'object', properties: { name: { type: 'string' }, azimuth: { type: 'number' }, elevation: { type: 'number' } }, required: ['azimuth', 'elevation'] },
          ],
          default: 'front',
          description: 'The side of the model that the picture shows, as a name or { azimuth, elevation } in degrees (azimuth 0 = front, 90 = right). Default "front".',
        },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Clip name, 0-based index, or "none"/"bind" for the bind pose. Pick the pose nearest to the drawing\'s.' },
        animation_time: { type: 'number', description: 'Moment of the clip in seconds.' },
        only: { ...NAMES, description: 'Only use meshes matching these names.' },
        hide: { ...NAMES, description: 'Leave out meshes matching these names (e.g. a weapon the drawing does not show).' },
        attachments,
        crop: {
          type: 'object',
          description: 'Part of the picture that holds the figure: { left, top, width, height } in pixels of the upright picture.',
          properties: { left: { type: 'number' }, top: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' }, normalized: { type: 'boolean' } },
          required: ['left', 'top', 'width', 'height'],
        },
        erase: { ...POLYGONS, description: 'Polygons [[x, y], ...] to paint out (weapon, text, ground line), in pixels of the whole picture.' },
        add: { ...POLYGONS, description: 'Polygons to count as figure (e.g. a white sleeve lost in a white background).' },
        normalized: { type: 'boolean', default: false, description: 'crop, erase and add are 0..1 fractions of the picture instead of pixels.' },
        background: { type: 'string', enum: ['auto', 'alpha', 'color'], default: 'auto', description: 'How the figure is told from the background: transparency, border colour, or auto (transparency when there is any).' },
        tolerance: { type: 'number', minimum: 0, maximum: 255, default: 24, description: 'How far a colour may be from the border\'s and still be background (largest difference of red, green, blue). Raise it when background is left over, lower it when parts of the figure are missing.' },
        mirror: { type: 'boolean', default: false, description: 'Flip the drawing left to right. The result says when that would fit better.' },
        pieces: { type: 'string', enum: ['largest', 'all'], default: 'largest', description: 'Keep only the biggest connected shape, or every shape of at least 1% of its size.' },
        holes: { type: 'string', enum: ['fill', 'keep'], default: 'fill', description: 'Closed-in gaps (between arm and body): fill them in both shapes, or keep them open in both.' },
        align: { type: 'string', enum: ['overlap', 'center'], default: 'overlap', description: 'Sideways placement: where the shapes share the most area, or with the middles of both on one line.' },
        height: { type: 'integer', minimum: 200, maximum: 2000, default: 1000, description: 'Height of both figures in pixels; lengths are measured in these steps (1000 = 0.1% of the height).' },
        differences: { type: 'integer', minimum: 0, maximum: 30, default: 6, description: 'How many of the largest differences to return.' },
        min_difference: { type: 'number', minimum: 0, maximum: 1, default: 0.01, description: 'Smallest difference to report, as a fraction of the height.' },
        profile: { type: 'integer', minimum: 0, maximum: 100, default: 0, description: 'Also return both widths and the overlap at this many heights, top to bottom.' },
        show_picture: { type: 'boolean', default: false, description: 'Add the picture with the outline that was found and a pixel ruler: check the extraction and read off erase polygons.' },
        labels: { type: 'boolean', default: true },
        scale: { type: 'number', exclusiveMinimum: 0, description: 'Scale of the model; changes the metres only.' },
        frame: { type: 'number', description: 'Blender .blend timeline frame.' },
        view_layer: { type: 'string', description: 'Blender .blend view layer name.' },
        format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
        output_path: { type: 'string', description: 'Optional output file for the image.' },
        return_images: { type: 'boolean', default: true, description: 'Include an inline preview.' },
        inline_max_size: { type: 'integer', minimum: 64, maximum: 4096 },
      },
      required: ['path', 'drawing'],
    },
  } as const;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], field: string): T | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!allowed.includes(v as T)) throw new Error(`Invalid "${field}": use ${allowed.map((a) => `"${a}"`).join(' or ')}.`);
  return v as T;
};
const number = (v: unknown, field: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Error(`Invalid "${field}": expected a number from ${min} to ${max}.`);
  return v;
};
const polygons = (v: unknown, field: string): Polygon[] | undefined => {
  if (v === undefined || v === null) return undefined;
  const pair = (p: unknown) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
  // One polygon alone is accepted as well as a list of them.
  const list = Array.isArray(v) && v.length && v.every(pair) ? [v] : v;
  if (!Array.isArray(list) || !list.every((p) => Array.isArray(p) && p.length >= 3 && p.every(pair))) {
    throw new Error(`Invalid "${field}": expected a list of polygons, each a list of at least three [x, y] points.`);
  }
  return list as Polygon[];
};
const names = (v: unknown) => {
  const list = [v ?? []].flat().filter((n): n is string => typeof n === 'string' && Boolean(n.trim())).map((n) => n.trim());
  return list.length ? list : undefined;
};

/** Checks the tool's arguments (snake_case, as in the schema). */
export function drawingOptions(args: Record<string, any>, attachments?: ModelAttachment[]): CompareDrawingOptions {
  const file = text(args.path);
  const drawing = text(args.drawing);
  if (!file) throw new Error('Missing or invalid "path": expected the path of a 3D model file.');
  if (!drawing) throw new Error('Missing or invalid "drawing": expected the path of a PNG, JPEG or WebP picture.');
  const crop = args.crop ?? undefined;
  if (crop !== undefined && !(['left', 'top', 'width', 'height'].every((k) => Number.isFinite(crop[k])) && crop.width > 0 && crop.height > 0)) {
    throw new Error('Invalid "crop": expected { left, top, width, height } as numbers.');
  }
  return {
    file,
    drawing,
    view: (args.view ?? undefined) as ViewSpec | undefined,
    animation: typeof args.animation === 'string' || typeof args.animation === 'number' ? args.animation : undefined,
    animationTime: number(args.animation_time, 'animation_time', 0, 1e6),
    only: names(args.only),
    hide: names(args.hide),
    attachments,
    scale: number(args.scale, 'scale', Number.MIN_VALUE, 1e9),
    frame: number(args.frame, 'frame', -1e9, 1e9),
    viewLayer: text(args.view_layer),
    crop,
    erase: polygons(args.erase, 'erase'),
    add: polygons(args.add, 'add'),
    normalized: args.normalized === true,
    backgroundFrom: oneOf(args.background, ['auto', 'alpha', 'color'], 'background'),
    tolerance: number(args.tolerance, 'tolerance', 0, 255),
    mirror: args.mirror === true,
    pieces: oneOf(args.pieces, ['largest', 'all'], 'pieces'),
    holes: oneOf(args.holes, ['fill', 'keep'], 'holes'),
    align: oneOf(args.align, ['overlap', 'center'], 'align'),
    height: number(args.height, 'height', 200, 2000),
    differences: number(args.differences, 'differences', 0, 30),
    minDifference: number(args.min_difference, 'min_difference', 0, 1),
    profile: number(args.profile, 'profile', 0, 100),
    showPicture: args.show_picture === true,
    labels: args.labels !== false,
    format: oneOf(args.format, ['png', 'jpeg'], 'format'),
    outputPath: text(args.output_path),
    inlineMaxSize: number(args.inline_max_size, 'inline_max_size', 64, 4096),
  };
}

/** For the command line, which has no schema check of its own: a misspelt setting is an error, not ignored. */
export function checkDrawingSettings(settings: Record<string, unknown>) {
  const known = Object.keys(drawingTool([], {}).inputSchema.properties).filter((k) => k !== 'attachments');
  const wrong = Object.keys(settings).find((k) => !known.includes(k));
  if (wrong === 'attachments') throw new Error('"attachments" work only through the MCP tool compare_3d_to_drawing.');
  if (wrong) throw new Error(`Unknown setting "${wrong}" in --options. Use: ${known.join(', ')}.`);
}

/** Checks the picture by its first bytes, so another kind of file never reaches the page. */
export async function checkPicture(file: string): Promise<{ file: string; type: 'png' | 'jpg' | 'webp' }> {
  const abs = path.resolve(file);
  const handle = await fs.promises.open(abs, 'r').catch(() => null);
  if (!handle) throw new Error(`Picture not found: ${abs}`);
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Picture not found: ${abs}`);
    const head = Buffer.alloc(12);
    await handle.read(head, 0, 12, 0);
    if (head.readUInt32BE(0) === 0x89504e47) return { file: abs, type: 'png' };
    if (head[0] === 0xff && head[1] === 0xd8) return { file: abs, type: 'jpg' };
    if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return { file: abs, type: 'webp' };
    throw new Error(`Not a PNG, JPEG or WebP picture: ${abs}`);
  } finally {
    await handle.close();
  }
}

export const DRAWING_CLI_HELP = `      --drawing <picture>   Compare the model with a figure in a picture instead of rendering: outlines at the same
                            height, overlap and largest width differences. Uses --views (one view), --animation,
                            --animation-time, --only, --hide, --height, --format, --out and --json, and:
      --options <json>      The other settings of compare_3d_to_drawing, for example
                            '{"crop":{"left":40,"top":10,"width":300,"height":700},"erase":[[[0,0],[90,0],[90,60]]],
                            "tolerance":30,"mirror":true,"show_picture":true}' (docs/agent-3d-tools.md lists them)`;
