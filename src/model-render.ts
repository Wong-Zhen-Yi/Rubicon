// Standalone headless 3D model snapshot, contact-sheet, turntable, and geometry inspector.
// Reuses Rubicon's studio-lit Three.js renderer (web/model-3d.js) over an ephemeral loopback server and headless
// Chromium CDP session. Never touches Rubicon's library database, config, or port 8420.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDrawingSettings, checkPicture, DRAWING_CLI_HELP, drawingOptions, type CompareDrawingOptions, type CompareDrawingResult } from './drawing-compare.ts';
import { writeGlb } from './glb-write.ts';
import { resolveBinary, run } from './ffmpeg.ts';
import { markExternalToolActive } from './idle.ts';
import { BLENDER_MODEL_FORMATS, blenderToGlbScript, BROWSER_MODEL_FORMATS, MODEL_RESOURCE_EXTENSIONS, modelFormat } from './model-meta.ts';
import { sampleSystemMemory } from './job-queue.ts';
import { evalBobPipe } from './studio3d/engine.ts';
import { colorToRgb } from './studio3d/scene.ts';
import { heavyTurn } from './heavy-turn.ts';
import { checkScriptFree, readOutlines, wrapPlateScript, type WrapShell } from './wrap-plate.ts';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.join(APP_ROOT, 'web');

const SOFTWARE_WEBGL = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
function hardwareWebglArgs(): string[] {
  if (process.platform === 'linux') return ['--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=vulkan'];
  if (process.platform === 'darwin') return ['--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=metal'];
  return ['--ignore-gpu-blocklist'];
}

const RENDER_TIMEOUT_MS = 120_000;
const IDLE_CLOSE_MS = 60_000;
/** Agents often think for a minute or more between two calls, and a new browser costs seconds. */
const KEEP_WARM_MS = 5 * 60_000;
/** Free memory (MB) the computer must have for an idle browser (about 300 MB) to stay open past the first minute. */
const KEEP_WARM_FREE_MB = 4096;
/** Converted Blender files are small and slow to make, so they outlive the browser. */
const BLEND_KEEP_MS = 30 * 60_000;
const MAX_BLEND_CACHE_ENTRIES = 16;
const SINGLE_INLINE_MAX_BYTES = 256 * 1024;
const MULTI_INLINE_MAX_BYTES = 160 * 1024;

interface ConvertedBlend {
  glb: string;
  at: number;
  /** Textures and linked .blend files it was made from, each with its size and time then. */
  uses: [file: string, stamp: string][];
}

/** Printed by Blender after a conversion: the other files the .blend reads. */
const USES_MARK = 'RUBICON_USES ';
const LIST_USES = `
import json
print("\\n${USES_MARK}" + json.dumps(sorted(set(bpy.utils.blend_paths(absolute=True, packed=False)))))`;

async function fileStamp(file: string): Promise<string> {
  const st = await fs.promises.stat(file).catch(() => null);
  return st ? `${st.mtimeMs}|${st.size}` : '';
}

/** Whether the files a conversion was made from are all as they were. */
async function stillCurrent(blend: ConvertedBlend): Promise<boolean> {
  if (!fs.existsSync(blend.glb)) return false;
  // A tiled or numbered texture is listed by a pattern, and changes to it can't be seen: trust that only briefly.
  if (blend.uses.some(([, stamp]) => !stamp) && Date.now() - blend.at > IDLE_CLOSE_MS) return false;
  const now = await Promise.all(blend.uses.map(([file]) => fileStamp(file)));
  return now.every((stamp, i) => stamp === blend.uses[i][1]);
}

function isWebglFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /webgl|context\s*lost|could not create|cdp connection closed|cdp closed|gpu|framebuffer|shader/i.test(msg);
}

export const VIEW_PRESETS = ['iso', 'front', 'back', 'left', 'right', 'top', 'bottom', 'iso-back'] as const;
export type ViewPreset = (typeof VIEW_PRESETS)[number];
export type ViewSpec = ViewPreset | string | { name?: string; azimuth: number; elevation: number };

export const MAP_VIEWS = ['base_color', 'ao', 'roughness', 'metallic', 'normal', 'emissive', 'vertex_color'] as const;
export type MapView = (typeof MAP_VIEWS)[number];

export interface ModelAttachment {
  /** Path to an extra 3D model file (.glb, .gltf, .obj, .stl, .blend, ...) to add to the scene. */
  file: string;
  /** Optional tag/name for this attachment (used by focus, highlight, hide, and measure; defaults to filename stem). */
  name?: string;
  /** Optional bone or node name (or substring) on the base model to attach to so it follows animations/poses. */
  bone?: string;
  /** Offset [x, y, z] in metres (local to bone when `bone` is set, or grounded character space when unattached). */
  position?: [number, number, number];
  /** Euler rotation [rx, ry, rz] in degrees (XYZ order). */
  rotation?: [number, number, number];
  /** Uniform scale multiplier or [sx, sy, sz]. */
  scale?: number | [number, number, number];
  /** Optional hex color tint (e.g. "#d95f24") to distinguish untextured prototype parts. */
  color?: string;
  /** Optional Blender .blend timeline frame. */
  frame?: number;
  /** Optional Blender .blend view layer name. */
  viewLayer?: string;
}

export interface RenderModelOptions {
  /** Absolute or relative path to a 3D model file on disk. */
  file: string;
  /** Output file path (single view or contact sheet) or output directory when saving multiple views. */
  outputPath?: string;
  /** Output directory when rendering multiple views (defaults to a temp dir or outputPath's directory). */
  outputDir?: string;
  /** Named views (iso, front, back, left, right, top, bottom, iso-back) or custom { azimuth, elevation }. */
  views?: ViewSpec[];
  /** When true and multiple views are requested, also composite a labeled contact sheet image. */
  contactSheet?: boolean;
  /** Contact sheet layout: 'grid' (default) or 'row' (single horizontal strip). */
  layout?: 'grid' | 'row';
  /** Contact sheet column count override (positive integer). */
  columns?: number;
  /** Draw view labels on contact sheet tiles (default true). */
  labels?: boolean;
  /** Output width in pixels (128-4096, default 1024). */
  width?: number;
  /** Output height in pixels (128-4096, default width). */
  height?: number;
  /** Image format: 'png' (default) or 'jpeg'. */
  format?: 'png' | 'jpeg';
  /** JPEG quality (0.1-1.0, default 0.92). */
  quality?: number;
  /** Render wireframe overlay. */
  wireframe?: boolean;
  /** Show X-ray armature/bones overlay if rigged. */
  rig?: boolean;
  /** Show studio floor grid. */
  grid?: boolean;
  /** CSS hex background (e.g. '#1d2027', '#ffffff') or 'transparent' (PNG only). */
  background?: string;
  /** Optional animation/pose clip index or name to select before capturing. */
  animation?: string | number;
  /** Optional animation timestamp in seconds. */
  animationTime?: number;
  /** Mesh/node name or list of names/substrings to frame tightly for close-up inspection. */
  focus?: string | string[];
  /** Normalized vertical height slice [minFrac, maxFrac] (0..1) to frame tightly (e.g. [0.45, 0.65] for waist). */
  yRange?: [number, number];
  /** Explicit camera look-at target [x, y, z] in model space. */
  target?: [number, number, number];
  /** Camera zoom multiplier (e.g. 2.0 = 2x closer). */
  zoom?: number;
  /** Only show meshes/objects matching these names or substrings. */
  only?: string | string[];
  /** Hide meshes/objects matching these names or substrings. */
  hide?: string | string[];
  /** Highlight meshes/objects matching these names or substrings while dimming all others. */
  highlight?: string | string[];
  /** Brightness multiplier for non-highlighted meshes when `highlight` is set (0.05..1.0, default 0.28). */
  highlightDim?: number;
  /** Optional accent color hex (e.g. "#ffaa22") applied to highlighted meshes for extra contrast. */
  highlightColor?: string;
  /** Show one texture map alone, unlit, with the values stored in the file. */
  mapView?: MapView;
  /** Paint triangles seen from behind in a loud colour: true (magenta) or a hex colour. */
  backfaces?: boolean | string;
  /** Use an orthographic camera instead of perspective (default false). */
  ortho?: boolean;
  /** Fractional framing margin on each side around the posed silhouette (0.0..0.4, default 0.05 -> ~90% fill). */
  margin?: number;
  /** Tone-mapping exposure multiplier (0.1..4.0, default 1.0). */
  exposure?: number;
  /** Blender .blend timeline frame to evaluate before exporting. */
  frame?: number;
  /** Blender .blend view layer name to export visible objects from. */
  viewLayer?: string;
  /** Extra 3D models to place in the scene or attach to named bones so they follow the pose. */
  attachments?: ModelAttachment[];
  /** Include base64 image payloads in the returned result (useful for MCP image responses). */
  includeData?: boolean;
  /** Maximum longest dimension in pixels for bounded inline previews (used when includeData is true). */
  inlineMaxSize?: number;
  /** Inline preview format strategy: 'auto' (preserve small PNGs, JPEG/scale large ones), 'png', or 'jpeg'. */
  inlineFormat?: 'auto' | 'png' | 'jpeg';
}

export interface InlineImagePreview {
  width: number;
  height: number;
  mimeType: 'image/png' | 'image/jpeg';
  bytes: number;
  base64: string;
}

export interface RenderedImage {
  view: string;
  path: string;
  width: number;
  height: number;
  mimeType: 'image/png' | 'image/jpeg';
  bytes: number;
  base64?: string;
  inline?: InlineImagePreview;
}

export interface ModelGeometryMeta {
  bounds: { width: number; height: number; depth: number; center: [number, number, number] };
  meshes: number;
  triangles: number;
  vertices: number;
  meshNames?: string[];
  groupNames?: string[];
  hasRig: boolean;
  boneCount: number;
  boneNames?: string[];
  animations: { name: string; duration: number }[];
}

export interface CompareModelEntry {
  /** Absolute or relative path to the 3D model file. */
  file: string;
  /** Optional column label (defaults to filename stem). */
  label?: string;
  /** Optional animation clip name or 0-based index (or "none"/"bind" for bind pose). */
  animation?: string | number;
  /** Optional animation timestamp in seconds. */
  animationTime?: number;
  /** Only render matching meshes/objects. */
  only?: string | string[];
  /** Hide matching meshes/objects. */
  hide?: string | string[];
  /** Highlight matching meshes while dimming all others. */
  highlight?: string | string[];
  /** Dim factor for non-highlighted meshes (0.05..1.0, default 0.28). */
  highlightDim?: number;
  /** Tone-mapping exposure override for this model. */
  exposure?: number;
  /** Uniform scale multiplier for this model (default 1.0). */
  scale?: number;
  /** Blender .blend timeline frame. */
  frame?: number;
  /** Blender .blend view layer name. */
  viewLayer?: string;
  /** Optional extra 3D models attached to this model (world space or bone-attached). */
  attachments?: ModelAttachment[];
}

export interface OutlineOverlaySpec {
  /** Index (0-based) or label substring of the source model whose silhouette is drawn (default 0). */
  source?: number | string;
  /** Target index, label substring, array of targets, or "all" (default: the other model, or all others when >2). */
  target?: number | string | (number | string)[] | 'all';
  /** Hex outline color (default "#38e8ff"). */
  color?: string;
  /** Outline thickness in pixels (1..5, default 2). */
  width?: number;
}

export interface CompareModelsOptions {
  /** Two or more models to compare side by side. */
  models: CompareModelEntry[];
  /** Views to render (one row per view, default ["front"]). */
  views?: ViewSpec[];
  /** Per-panel width in pixels (128-2048, default 512). */
  width?: number;
  /** Per-panel height in pixels (128-2048, default 768). */
  height?: number;
  /** Use an orthographic camera with one shared scale (default true). */
  ortho?: boolean;
  /** Fractional margin on each side of the shared framing box (default 0.06). */
  margin?: number;
  /** Draw a shared ground line at Y = 0 across all models (default true). */
  groundLine?: boolean;
  /** Draw horizontal height measurement lines: true for automatic ticks + peak heights, or explicit numeric heights. */
  heightLines?: boolean | number[];
  /** Unit suffix printed on height measurements (default "m"). */
  unit?: string;
  /** Overlay one model's silhouette outline over another model. */
  outlineOverlay?: boolean | OutlineOverlaySpec;
  /** Draw column labels and view badges (default true). */
  labels?: boolean;
  /** Output image format: "png" (default) or "jpeg". */
  format?: 'png' | 'jpeg';
  /** JPEG quality (0.1..1.0, default 0.92). */
  quality?: number;
  /** Background hex color (default "#1d2027"). */
  background?: string;
  /** Wireframe overlay. */
  wireframe?: boolean;
  /** X-ray bone rig overlay. */
  rig?: boolean;
  /** Studio floor grid. */
  grid?: boolean;
  /** Output file path for the comparison sheet. */
  outputPath?: string;
  /** Include base64 image data on the returned image object. */
  includeData?: boolean;
  /** Max longest dimension in pixels for bounded inline MCP preview. */
  inlineMaxSize?: number;
  /** Inline preview format: "auto", "png", or "jpeg". */
  inlineFormat?: 'auto' | 'png' | 'jpeg';
}

export interface CompareModelsResult {
  image: RenderedImage;
  views: string[];
  models: {
    label: string;
    file: string;
    format: string;
    scale: number;
    bounds: { width: number; height: number; depth: number };
    animation: string | null;
    animationTime: number | null;
    boneCount: number;
    triangles: number;
  }[];
  sharedScale: { ortho: boolean; pixelsPerUnit: number; orthoHeight: number; unit: string };
  heightLines?: number[];
  outlineOverlay?: { source: string; targets: string[]; color: string; width: number };
}

export interface RenderModelResult {
  file: string;
  format: string;
  images: RenderedImage[];
  sheet?: RenderedImage;
  meta: ModelGeometryMeta | null;
  /** With `mapView`: what was shown, and which meshes have that map or lack it. */
  mapView?: { map: MapView; shows: string; meshesWithMap: string[]; meshesWithoutMap: string[] };
  /** With `backfaces`: percent of each picture's pixels that show a triangle from behind. */
  backfacePercent?: Record<string, number>;
}

export interface RenderTurntableOptions {
  file: string;
  outputPath?: string;
  size?: number;
  frames?: number;
  /** Optional animation/pose clip index or name to play during the turntable ("none"/"bind" for the bind pose). */
  animation?: string | number;
  /** Hold this moment of the clip, in seconds, instead of playing it while the model turns. */
  animationTime?: number;
  /** Only show meshes/objects matching these names or substrings. */
  only?: string | string[];
  /** Hide meshes/objects matching these names or substrings. */
  hide?: string | string[];
  /** Highlight meshes/objects matching these names or substrings while dimming all others. */
  highlight?: string | string[];
  /** Brightness multiplier for non-highlighted meshes when `highlight` is set (0.05..1.0, default 0.28). */
  highlightDim?: number;
  /** Optional accent color hex (e.g. "#ffaa22") applied to highlighted meshes for extra contrast. */
  highlightColor?: string;
  /** Use an orthographic camera instead of perspective (default false). */
  ortho?: boolean;
  /** Fractional framing margin on each side around the posed silhouette (0.0..0.4, default 0.05 -> ~90% fill). */
  margin?: number;
  /** Tone-mapping exposure multiplier (0.1..4.0, default 1.0). */
  exposure?: number;
  /** Blender .blend timeline frame to evaluate before exporting. */
  frame?: number;
  /** Blender .blend view layer name to export visible objects from. */
  viewLayer?: string;
}

export interface InspectModelOptions {
  /** Blender .blend timeline frame to evaluate before inspecting. */
  frame?: number;
  /** Blender .blend view layer name to inspect. */
  viewLayer?: string;
  /** Optional animation clip name, 0-based index, or "none"/"bind" to pose before inspecting. */
  animation?: string | number;
  /** Optional animation timestamp in seconds. */
  animationTime?: number;
  /** Optional extra 3D models attached to the base model. */
  attachments?: ModelAttachment[];
}

/** One measurement for `measure`: see MEASUREMENT_HELP for the fields of each type. */
export interface ModelMeasurement {
  type: 'distance' | 'size' | 'girth' | 'clearance';
  /** Optional name echoed back on the result. */
  label?: string;
  [key: string]: unknown;
}

export interface MeasureModelOptions {
  /** Absolute or relative path to the 3D model file. */
  file: string;
  /** Measurements to take, in order. */
  measurements: ModelMeasurement[];
  /** Optional animation clip name, 0-based index, or "none"/"bind". */
  animation?: string | number;
  /** Optional animation timestamp in seconds. */
  animationTime?: number;
  /** Meshes to leave out before measuring (names or substrings). */
  hide?: string | string[];
  /** Extra models placed in the scene or on a bone; their `name` can be used as a mesh name. */
  attachments?: ModelAttachment[];
  /** Also return every mesh and group name. */
  names?: boolean;
  /** Blender .blend timeline frame. */
  frame?: number;
  /** Blender .blend view layer name. */
  viewLayer?: string;
}

export interface MeasureModelResult {
  file: string;
  format: string;
  animation: string | null;
  animationTime: number | null;
  /** What the coordinates and lengths mean. */
  space: string;
  bounds: { width: number; height: number; depth: number };
  baseHeight: number;
  /** Number of meshes, attachments included. */
  meshes: number;
  /** With `names`: every mesh name, and the names of the groups they sit in. */
  meshNames?: string[];
  groupNames?: string[];
  attachments: { name: string; bone: string | null }[];
  /** One entry per requested measurement, each with `ok`, its numbers, and an `accuracy` sentence. */
  results: Record<string, unknown>[];
}

export interface FitPlateOptions {
  /** The body: path to the model the plate must follow (e.g. the character). */
  file: string;
  /** The plate: a closed solid modelled flat, placed where it should sit (file, bone, position, rotation, scale). */
  plate: ModelAttachment;
  /** Where to write the fitted plate (.glb). */
  outputPath: string;
  /** Distance to keep between the body and the plate's inner face, in model units (default 0.005). */
  offset?: number;
  /** Direction from the body out through the plate: "auto" (default), "+x"/"-x"/"+y"/"-y"/"+z"/"-z" in the plate's own axes, or [x, y, z] in scene space. */
  outward?: string | [number, number, number];
  /** "quadratic" (default: one even bend each way), "plane" (tilt only) or "smooth" (a blurred copy of the body). */
  curve?: 'quadratic' | 'plane' | 'smooth';
  /** For curve "smooth": blur width as a fraction of the plate (0.05..1, default 0.3). Larger is gentler. */
  smooth?: number;
  /** Body samples across the plate (8..96, default 40). */
  grid?: number;
  /** Longest edge allowed in the fitted plate; shorter means a smoother bend and more triangles (default: 1/24 of the plate). */
  maxEdge?: number;
  /** Keep the plate's size along the bend instead of stretching it over its old footprint (default true). */
  keepSize?: boolean;
  /** How far in front of and behind the plate to look for the body (default: 0.75 x the plate's width). */
  reach?: number;
  /** Body meshes to fit to (names or substrings; default: all of the body). */
  body?: string | string[];
  /** Body meshes to leave out (e.g. a weapon held in front of the chest). */
  hide?: string | string[];
  /** Pose to fit in: clip name, index, or "none"/"bind" (default: first clip at time 0). */
  animation?: string | number;
  animationTime?: number;
  frame?: number;
  viewLayer?: string;
}

export interface FitPlateResult {
  file: string;
  plate: string;
  output: string;
  bytes: number;
  animation: string | null;
  outward: { direction: [number, number, number]; from: string };
  stats: Record<string, unknown>;
  /** The fitted plate measured against the real body surface. */
  check: { overlapping: boolean; minGap: number | null; overlapDepth: number; tolerance: number };
  /** Plain-words verdict on the result, including anything that is not good enough. */
  quality: string;
}

export interface WrapPlateOptions {
  /** The body: path to the model with the limb. */
  file: string;
  /** Where to write the plate (.glb). Its Bob script goes next to it (.pipe). */
  outputPath: string;
  /** The limb's bone; the centre line runs from it to `toBone` (default: its furthest child bone) or to `to`. */
  bone?: string;
  toBone?: string;
  /** Ends of the centre line in grounded scene space, instead of (or on top of) the bones. */
  from?: [number, number, number];
  to?: [number, number, number];
  /** Where the plate starts and ends, as fractions of the centre line (default 0.1 and 0.9). */
  start?: number;
  end?: number;
  /** Which way the middle of the plate faces: front (default), back, left, right, up, down or a direction in scene space. */
  facing?: string | [number, number, number];
  /** Degrees round the limb (default 180, 360 = a closed sleeve), or [from, to] counted from `facing`. */
  arc?: number | [number, number];
  /** Smallest distance between the body and the plate, and the plate's thickness, in model units. */
  gap?: number;
  thickness?: number;
  /** Facets round the whole limb (default 12), or their directions in degrees from `facing`. */
  facets?: number;
  facetAngles?: number[];
  /** Rows of facets along the limb (default 2), or where the creases between them lie, as fractions of the centre line. */
  rows?: number;
  rowAt?: number[];
  /** The plate's own outline: points, or shapes { view, points, cut }. */
  outline?: unknown;
  /** Bones whose surface counts as the limb (default: the bone and those along the centre line). */
  bones?: string[];
  reach?: number;
  body?: string | string[];
  hide?: string | string[];
  animation?: string | number;
  animationTime?: number;
  color?: string | [number, number, number];
  frame?: number;
  viewLayer?: string;
}

export interface WrapPlateResult {
  file: string;
  output: string;
  script: string;
  bytes: number;
  animation: string | null;
  /** Ready to use in `attachments`. */
  attachment: ModelAttachment;
  /** What the numbers in `outline` refer to: the plate's own space. */
  size: Record<string, unknown>;
  limb: Record<string, unknown>;
  thickness: number;
  /** Distance from the plate's inner face to the limb. */
  standOff: { least: number; mean: number; most: number } | null;
  check: Record<string, unknown>;
  facing: [number, number, number];
  quality: string;
}

/** Field reference for `measure`, shared by the MCP tool description and the CLI help. */
export const MEASUREMENT_HELP = [
  'distance: { type:"distance", from, to } - from/to are "bone:Name", "mesh:Name" (centre of its box) or [x,y,z]. Exact.',
  'size: { type:"size", mesh } - posed bounding box (width X, height Y, depth Z) of the named mesh or attachment. Exact.',
  'girth: { type:"girth", mesh?, height | height_frac, around? } - length round the body on a level cut at that height above the ground; or { type:"girth", mesh?, bone, to_bone, t? } - cut square to the line between two bones (arm, thigh), t = 0..1 along it. Returns girth (follows the surface) and tape (pulled tight). Exact for the mesh outline.',
  'clearance: { type:"clearance", a, b?, spacing?, max_overlap? } - smallest gap or deepest overlap between mesh/attachment a and b (default b: the base model). Sampled; the result states the tolerance.',
].join('\n');

export interface RenderTurntableResult {
  file: string;
  format: string;
  output: string;
  bytes: number;
  size: number;
  frames: number;
}

export interface InspectModelResult {
  file: string;
  format: string;
  size: number;
  meta: ModelGeometryMeta | null;
  /** For a .pipe script: solids that are not closed, and Bob's messages. */
  build?: { open: string[]; messages: string[] };
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

function browserCandidates(): string[] {
  const configured = process.env.RUBICON_CHROME?.trim();
  if (configured) return [configured];
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    const out: string[] = [];
    for (const root of roots) {
      out.push(
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
    return [...out, 'chrome', 'msedge'];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      'google-chrome', 'chromium',
    ];
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', '/snap/bin/chromium', 'microsoft-edge', 'brave-browser'];
}

function blenderCandidates(): string[] {
  const configured = process.env.RUBICON_BLENDER?.trim();
  if (configured) return [configured];
  if (process.platform === 'darwin') {
    return ['blender', '/Applications/Blender.app/Contents/MacOS/Blender', '/opt/homebrew/bin/blender', '/usr/local/bin/blender'];
  }
  if (process.platform === 'win32') return ['blender'];
  return ['blender', '/snap/bin/blender', '/usr/local/bin/blender'];
}

async function findExecutable(candidates: string[]): Promise<string | null> {
  for (const bin of candidates) {
    try {
      const r = await run(bin, ['--version'], { timeoutMs: 5000 });
      if (r.code === 0) return bin;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function decodeDataUrl(dataUrl: string): Buffer {
  const idx = dataUrl.indexOf(',');
  if (idx < 0) throw new Error('Invalid image data URL.');
  return Buffer.from(dataUrl.slice(idx + 1), 'base64');
}

function sanitizeStem(file: string): string {
  const base = path.basename(file, path.extname(file)).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return base || 'model';
}

interface MountedModel {
  id: number;
  file: string;
  dir: string;
  format: string;
  size: number;
  name: string;
  convertedGlb?: string;
  cachedBlend?: boolean;
  /** For a .pipe script: what Bob said about the parts it built. */
  build?: { open: string[]; messages: string[] };
}

/**
 * Reusable headless Chromium + ephemeral loopback HTTP session for rendering arbitrary local 3D model files.
 * Keeps the browser warm across consecutive calls (e.g. MCP tool calls) and auto-closes after idle.
 */
/** Throws when an output would replace one of the files it is made from. */
function refuseInput(output: string, inputs: string[]): void {
  const real = (file: string) => {
    try {
      return fs.realpathSync.native(path.resolve(file)).toLowerCase();
    } catch {
      return path.resolve(file).toLowerCase();
    }
  };
  if (inputs.some((file) => real(file) === real(output))) throw new Error(`${path.basename(output)} is one of the input files and would be lost. Choose another output path.`);
}

export class ModelRenderSession {
  private server: http.Server | null = null;
  private origin: string | null = null;
  private token = randomBytes(24).toString('hex');
  private browserBin: Promise<string | null> | null = null;
  private blenderBin: Promise<string | null> | null = null;
  private child: ReturnType<typeof spawn> | null = null;
  private ws: WebSocket | null = null;
  private profileDir: string | null = null;
  private tempDir: string | null = null;
  private mounted = new Map<number, MountedModel>();
  private blendCache = new Map<string, ConvertedBlend>();
  private blendConversions = 0;
  private nextSlot = 1;
  private nextCdpId = 1;
  private inflight = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private lastUsed = 0;
  private keepWarmMs: number;
  private roomToStay: () => boolean;
  private idleMs: number;
  private forceSoftwareWebgl: boolean;
  private webglMode: 'hardware' | 'software' | null = null;
  private webglRenderer = '';

  constructor({ idleMs = IDLE_CLOSE_MS, keepWarmMs = KEEP_WARM_MS, roomToStay, softwareWebgl }: {
    /** How long the browser is left open after a call before anything is checked. 0: until close(). */
    idleMs?: number;
    /** How long it may stay open in all while the computer has memory to spare. */
    keepWarmMs?: number;
    roomToStay?: () => boolean;
    softwareWebgl?: boolean;
  } = {}) {
    this.idleMs = idleMs;
    this.keepWarmMs = keepWarmMs;
    this.roomToStay = roomToStay ?? (() => sampleSystemMemory().availableMb >= KEEP_WARM_FREE_MB);
    this.forceSoftwareWebgl = softwareWebgl ?? process.env.RUBICON_SOFTWARE_WEBGL === '1';
  }

  /** Diagnostics for the active WebGL backend ('hardware' or 'software') and GPU renderer string. */
  get webglBackend(): { mode: 'hardware' | 'software' | null; renderer: string } {
    return { mode: this.webglMode, renderer: this.webglRenderer };
  }

  /** Number of Blender .blend -> GLB conversions executed in this session (excludes cache hits). */
  get blendConversionCount(): number {
    return this.blendConversions;
  }

  private bumpIdle() {
    this.lastUsed = Date.now();
    this.armIdle();
  }

  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => this.whenIdle(), this.idleMs);
    this.idleTimer.unref();
  }

  /** Closes in steps: the browser first, as soon as memory is short, and the converted Blender files much later. */
  private whenIdle() {
    this.idleTimer = null;
    const seen = this.lastUsed;
    const idle = Date.now() - seen;
    if (this.child && idle < this.keepWarmMs && this.roomToStay()) return this.armIdle();
    // In the queue, so a call that starts now neither loses its browser nor waits on one that is closing.
    this.queue = this.queue.then(async () => {
      if (this.lastUsed !== seen || this.idleTimer) return;
      if (idle >= BLEND_KEEP_MS || !this.blendCache.size) return this.close();
      await this.closeBrowser();
      this.closeServer();
      this.armIdle();
    }).catch(() => {});
  }

  private async ensureServer() {
    if (this.server && this.origin) return this.origin;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Could not bind loopback render server.');
    }
    this.server = server;
    this.origin = `http://127.0.0.1:${addr.port}`;
    return this.origin;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.startsWith('/api/models/')) {
        if (req.headers.authorization !== `Bearer ${this.token}`) {
          res.writeHead(401).end();
          return;
        }
        const m = /^\/api\/models\/(\d+)\/(view\.glb|files\/(.+))$/.exec(pathname);
        if (!m) {
          res.writeHead(404).end();
          return;
        }
        const slot = this.mounted.get(Number(m[1]));
        if (!slot) {
          res.writeHead(404).end();
          return;
        }
        if (m[2] === 'view.glb') {
          const glbTarget = slot.convertedGlb && fs.existsSync(slot.convertedGlb)
            ? slot.convertedGlb
            : slot.format === 'glb'
              ? slot.file
              : null;
          if (!glbTarget) {
            res.writeHead(404).end();
            return;
          }
          await this.streamFile(res, glbTarget, 'model/gltf-binary');
          return;
        }
        const rel = m[3];
        if (!rel || rel.includes('\0') || rel.startsWith('/') || rel.includes('\\')) {
          res.writeHead(400).end();
          return;
        }
        const target = path.resolve(slot.dir, rel);
        const relCheck = path.relative(slot.dir, target);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          res.writeHead(403).end();
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const isMain = target === slot.file;
        if (!isMain && !MODEL_RESOURCE_EXTENSIONS.has(ext)) {
          res.writeHead(403).end();
          return;
        }
        await this.streamFile(res, target, MIME[ext] ?? 'application/octet-stream');
        return;
      }

      // Serve static renderer assets from web/.
      const relWeb = pathname === '/' ? 'model-prewarm.html' : pathname.replace(/^\/+/, '');
      const filePath = path.resolve(WEB_DIR, relWeb);
      const webRel = path.relative(WEB_DIR, filePath);
      if (webRel.startsWith('..') || path.isAbsolute(webRel)) {
        res.writeHead(403).end();
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      await this.streamFile(res, filePath, MIME[ext] ?? 'application/octet-stream');
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.end();
    }
  }

  private async streamFile(res: http.ServerResponse, filePath: string, contentType: string) {
    try {
      const st = await fs.promises.stat(filePath);
      if (!st.isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      fs.createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  }

  private async launchBrowser(mode: 'hardware' | 'software') {
    await this.closeBrowser();
    const origin = await this.ensureServer();
    this.browserBin ??= findExecutable(browserCandidates());
    const bin = await this.browserBin;
    if (!bin) {
      throw new Error('No Chromium/Chrome/Edge browser found for 3D rendering. Install Google Chrome or set RUBICON_CHROME.');
    }

    const profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-chrome-'));
    this.profileDir = profile;
    const url = `${origin}/model-prewarm.html`;
    const webglArgs = mode === 'software' ? SOFTWARE_WEBGL : hardwareWebglArgs();
    const args = [
      '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
      '--window-size=1024,1024', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      ...webglArgs,
      url,
    ];
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;

    let stderr = '';
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for headless browser.')), 15_000);
      const onExit = (code: number | null) => {
        clearTimeout(timer);
        reject(new Error(`Headless browser exited (${code}).`));
      };
      child.once('exit', onExit);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          clearTimeout(timer);
          child.off('exit', onExit);
          resolve(m[1]);
        }
      });
    });

    const port = new URL(wsUrl).port;
    let pageWs = '';
    for (let i = 0; i < 80 && !pageWs; i++) {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type?: string; url?: string; webSocketDebuggerUrl?: string }[];
      pageWs = targets.find((t) => t.type === 'page' && t.url?.startsWith(origin))?.webSocketDebuggerUrl ?? '';
      if (!pageWs) await new Promise((r) => setTimeout(r, 100));
    }
    if (!pageWs) throw new Error('Headless browser page target not found.');

    const socket = new WebSocket(pageWs);
    this.ws = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout.')), 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket error.')); }, { once: true });
    });

    socket.addEventListener('message', (ev) => {
      let msg: any;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      const entry = this.inflight.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.inflight.delete(msg.id);
      entry.resolve(msg);
    });
    socket.addEventListener('close', () => {
      for (const [id, entry] of this.inflight) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP connection closed.'));
        this.inflight.delete(id);
      }
    });

    await this.cdpSend('Network.enable', {});
    await this.cdpSend('Network.setExtraHTTPHeaders', { headers: { Authorization: `Bearer ${this.token}` } });

    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) {
      ready = Boolean(await this.evalJs('typeof window.__captureModel === "function"', 5_000).catch(() => false));
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error('Headless 3D renderer page did not become ready.');

    const probe = await this.evalJs('window.__probeWebgl()', 15_000) as { ok?: boolean; renderer?: string; reason?: string } | null;
    if (!probe?.ok) {
      throw new Error(`WebGL initialization failed (${mode}): ${probe?.reason || 'unknown error'}`);
    }
    this.webglMode = mode;
    this.webglRenderer = probe.renderer ?? '';
  }

  private async ensureBrowser() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.child && this.child.exitCode === null) {
      return;
    }
    if (this.forceSoftwareWebgl) {
      await this.launchBrowser('software');
      return;
    }
    try {
      await this.launchBrowser('hardware');
    } catch {
      await this.closeBrowser();
      this.forceSoftwareWebgl = true;
      await this.launchBrowser('software');
    }
  }

  private async withWebglFallback<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureBrowser();
    try {
      return await fn();
    } catch (err) {
      if (this.webglMode === 'hardware' && isWebglFailure(err)) {
        await this.closeBrowser();
        this.forceSoftwareWebgl = true;
        await this.launchBrowser('software');
        return await fn();
      }
      throw err;
    }
  }

  private cdpSend(method: string, params: object, timeoutMs = 30_000) {
    return new Promise<any>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error('CDP closed.'));
      const id = this.nextCdpId++;
      const timer = setTimeout(() => {
        this.inflight.delete(id);
        reject(new Error(`CDP ${method} timed out.`));
      }, timeoutMs);
      this.inflight.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private async evalJs(expression: string, timeoutMs = RENDER_TIMEOUT_MS) {
    for (let attempt = 0; ; attempt++) {
      const res = await this.cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
      const error = res.error?.message ?? res.result?.exceptionDetails?.exception?.description;
      if (error && attempt < 10 && /context was destroyed|Cannot find context/i.test(error)) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      if (error) throw new Error(error);
      return res.result?.result?.value;
    }
  }

  private async mountFile(
    filePath: string,
    blendOpts: { frame?: number; viewLayer?: string } = {},
  ): Promise<{ slot: MountedModel; summary: object; cleanup: () => Promise<void> }> {
    const abs = path.resolve(filePath);
    const st = await fs.promises.stat(abs).catch(() => null);
    if (!st?.isFile()) throw new Error(`Model file not found: ${abs}`);
    const format = modelFormat(abs);
    if (!BROWSER_MODEL_FORMATS.has(format) && !BLENDER_MODEL_FORMATS.has(format) && format !== 'pipe') {
      throw new Error(`Unsupported 3D model format ".${format || '(none)'}". Supported: ${[...BROWSER_MODEL_FORMATS, ...BLENDER_MODEL_FORMATS, 'pipe'].join(', ')}.`);
    }
    const id = this.nextSlot++;
    const slot: MountedModel = {
      id,
      file: abs,
      dir: path.dirname(abs),
      format,
      size: st.size,
      name: path.basename(abs),
    };
    if (BLENDER_MODEL_FORMATS.has(format)) {
      const frame = typeof blendOpts.frame === 'number' && Number.isFinite(blendOpts.frame) ? blendOpts.frame : undefined;
      const viewLayer = typeof blendOpts.viewLayer === 'string' && blendOpts.viewLayer.trim() ? blendOpts.viewLayer.trim() : undefined;
      const cacheKey = `${abs}|${st.mtimeMs}|${st.size}|${frame ?? 'default'}|${viewLayer?.toLowerCase() ?? 'default'}`;
      const cached = this.blendCache.get(cacheKey);
      if (cached && await stillCurrent(cached)) {
        // Refresh LRU position.
        this.blendCache.delete(cacheKey);
        this.blendCache.set(cacheKey, cached);
        slot.convertedGlb = cached.glb;
        slot.cachedBlend = true;
      } else {
        this.blenderBin ??= findExecutable(blenderCandidates());
        const blender = await this.blenderBin;
        if (!blender) throw new Error('Blender is required to render .blend files. Install Blender or set RUBICON_BLENDER.');
        this.tempDir ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-work-'));
        const outGlb = path.join(this.tempDir, `blend-${id}-${randomBytes(4).toString('hex')}.glb`);
        const script = blenderToGlbScript({ frame, viewLayer }) + LIST_USES;
        const conv = await run(
          blender,
          ['--background', '--factory-startup', '--disable-autoexec', '-noaudio', '--python-exit-code', '1', '--python-expr', script, '--', abs, outGlb],
          { timeoutMs: 120_000 },
        );
        if (conv.code !== 0 || !fs.existsSync(outGlb)) {
          await fs.promises.rm(outGlb, { force: true }).catch(() => {});
          const lines = conv.stderr.toString().split(/\r?\n/).map((l) => l.trim());
          const errLine = lines.find((l) => /RuntimeError:|ValueError:|KeyError:/i.test(l))
            ?? lines.filter((l) => /Error:/i.test(l)).pop();
          throw new Error(errLine ? `Blender could not convert ${slot.name}: ${errLine}` : `Blender could not convert ${slot.name} to glTF.`);
        }
        this.blendConversions++;
        if (cached) await fs.promises.rm(cached.glb, { force: true }).catch(() => {});
        const listed = conv.stdout.toString().split(/\r?\n/).findLast((l) => l.startsWith(USES_MARK));
        const uses: string[] = listed ? JSON.parse(listed.slice(USES_MARK.length)) : [];
        this.blendCache.delete(cacheKey);
        this.blendCache.set(cacheKey, {
          glb: outGlb,
          at: Date.now(),
          // Without the list, treat it like a file that can't be checked.
          uses: listed ? await Promise.all(uses.map(async (f): Promise<[string, string]> => [f, await fileStamp(f)])) : [['', '']],
        });
        while (this.blendCache.size > MAX_BLEND_CACHE_ENTRIES) {
          const oldest = this.blendCache.entries().next().value;
          if (!oldest) break;
          const [oldKey, { glb: oldPath }] = oldest;
          this.blendCache.delete(oldKey);
          const stillMounted = [...this.mounted.values()].some((m) => m.convertedGlb === oldPath);
          if (!stillMounted) await fs.promises.rm(oldPath, { force: true }).catch(() => {});
        }
        slot.convertedGlb = outGlb;
        slot.cachedBlend = true;
      }
    }
    if (format === 'pipe') {
      // A Bob-Pipe script is built for this call only: it may include other files, so an earlier build can't be trusted.
      this.tempDir ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-work-'));
      const outGlb = path.join(this.tempDir, `pipe-${id}-${randomBytes(4).toString('hex')}.glb`);
      const built = await evalBobPipe({ pipe: await fs.promises.readFile(abs, 'utf8'), cwd: slot.dir, outGlb });
      if (!built.ok || !fs.existsSync(outGlb)) {
        await fs.promises.rm(outGlb, { force: true }).catch(() => {});
        throw new Error(`Could not build ${slot.name}: ${built.error ?? 'the script made no parts.'}`);
      }
      if (!Object.keys(built.parts).length) {
        await fs.promises.rm(outGlb, { force: true }).catch(() => {});
        throw new Error(`${slot.name} makes no parts, so there is nothing to show.`);
      }
      slot.convertedGlb = outGlb;
      slot.build = {
        open: Object.entries(built.parts).filter(([, p]) => !p.watertight).map(([name]) => name),
        messages: built.log.slice(0, 20),
      };
    }
    this.mounted.set(id, slot);
    const summary = {
      id,
      format: format === 'pipe' ? 'glb' : format,
      size: st.size,
      view: slot.convertedGlb
        ? `/api/models/${id}/view.glb`
        : `/api/models/${id}/files/${encodeURIComponent(slot.name)}`,
    };
    const cleanup = async () => {
      this.mounted.delete(id);
      if (slot.convertedGlb && !slot.cachedBlend) {
        await fs.promises.rm(slot.convertedGlb, { force: true }).catch(() => {});
      }
    };
    return { slot, summary, cleanup };
  }

  private async maybeBuildInlinePreview(
    dataUrl: string,
    img: RenderedImage,
    opts: { maxSize: number; format: 'auto' | 'png' | 'jpeg'; byteBudget: number; background?: string },
  ): Promise<InlineImagePreview | undefined> {
    const { maxSize, format, byteBudget, background } = opts;
    const fitsDim = img.width <= maxSize && img.height <= maxSize;
    if (format === 'auto' && fitsDim && img.bytes <= byteBudget) return undefined;
    if (format === 'png' && img.mimeType === 'image/png' && fitsDim) return undefined;
    if (format === 'jpeg' && img.mimeType === 'image/jpeg' && fitsDim) return undefined;

    const targetFormat: 'png' | 'jpeg' = format === 'png'
      ? 'png'
      : format === 'jpeg'
        ? 'jpeg'
        : (background === 'transparent' && img.mimeType === 'image/png' ? 'png' : 'jpeg');

    const res = await this.evalJs(
      `window.__makePreview(${JSON.stringify(dataUrl)}, ${JSON.stringify({
        maxSize,
        format: targetFormat,
        quality: 0.85,
        background: background ?? null,
      })})`,
    );
    if (!res?.ok || !res.dataUrl) return undefined;
    const buf = decodeDataUrl(res.dataUrl);
    return {
      width: res.width,
      height: res.height,
      mimeType: res.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      bytes: buf.length,
      base64: buf.toString('base64'),
    };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const runWithActivity = async () => {
      // Signal to any running Rubicon server that 3D render/inspect tools are active so it defers auto-scans.
      void markExternalToolActive();
      try {
        return await fn();
      } finally {
        void markExternalToolActive();
      }
    };
    const p = this.queue.then(runWithActivity, runWithActivity);
    this.queue = p.then(() => undefined, () => undefined);
    return p;
  }

  private async mountAttachments(attachments?: ModelAttachment[]) {
    if (!attachments?.length) return { payloads: [] as object[], cleanup: async () => {} };
    const mounted: { summary: object; cleanup: () => Promise<void>; att: ModelAttachment; slot: MountedModel }[] = [];
    try {
      for (const att of attachments) {
        const m = await this.mountFile(att.file, { frame: att.frame, viewLayer: att.viewLayer });
        mounted.push({ ...m, att });
      }
      const payloads = mounted.map(({ summary, att, slot }) => ({
        model: summary,
        name: att.name?.trim() || path.basename(slot.file, path.extname(slot.file)),
        bone: att.bone?.trim() || null,
        position: att.position ?? null,
        rotation: att.rotation ?? null,
        scale: att.scale ?? null,
        color: att.color ?? null,
      }));
      const cleanup = async () => {
        for (const m of mounted) await m.cleanup();
      };
      return { payloads, cleanup };
    } catch (err) {
      for (const m of mounted) await m.cleanup();
      throw err;
    }
  }

  render(opts: RenderModelOptions): Promise<RenderModelResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const { slot, summary, cleanup } = await this.mountFile(opts.file, { frame: opts.frame, viewLayer: opts.viewLayer });
      const attMount = await this.mountAttachments(opts.attachments);
      try {
        const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
        const ext = format === 'jpeg' ? 'jpg' : 'png';
        const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const views = opts.views?.length ? opts.views : ['iso'];
        const captureOpts = {
          views,
          width: opts.width,
          height: opts.height,
          format,
          quality: opts.quality,
          wireframe: !!opts.wireframe,
          rig: !!opts.rig,
          grid: !!opts.grid,
          background: opts.background ?? null,
          animation: opts.animation ?? null,
          animationTime: opts.animationTime ?? null,
          contactSheet: !!opts.contactSheet,
          layout: opts.layout ?? 'grid',
          columns: opts.columns ?? null,
          labels: opts.labels !== false,
          focus: opts.focus ?? null,
          yRange: opts.yRange ?? null,
          target: opts.target ?? null,
          zoom: opts.zoom ?? null,
          only: opts.only ?? null,
          hide: opts.hide ?? null,
          highlight: opts.highlight ?? null,
          highlightDim: opts.highlightDim ?? 0.28,
          highlightColor: opts.highlightColor ?? null,
          mapView: opts.mapView ?? null,
          backfaces: opts.backfaces || null,
          ortho: !!opts.ortho,
          margin: opts.margin ?? 0.05,
          exposure: opts.exposure ?? null,
          attachments: attMount.payloads,
          full: true,
        };
        const res = await this.withWebglFallback(async () => {
          const out = await this.evalJs(`window.__captureModel(${JSON.stringify(summary)}, ${JSON.stringify(captureOpts)})`);
          if (!out?.ok) throw new Error(out?.error || '3D model render failed.');
          return out;
        });

        const stem = sanitizeStem(slot.file);
        const multi = res.shots.length > 1;
        const baseDir = opts.outputDir
          ? path.resolve(opts.outputDir)
          : opts.outputPath
            ? path.dirname(path.resolve(opts.outputPath))
            : await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-shots-'));
        await fs.promises.mkdir(baseDir, { recursive: true });

        const wantInlineOpt = Boolean(opts.includeData && (opts.inlineFormat !== undefined || opts.inlineMaxSize !== undefined));
        const inlineFormat = opts.inlineFormat ?? 'auto';
        const rawShots = res.shots as { view: string; dataUrl: string; width: number; height: number }[];
        const images: RenderedImage[] = [];
        for (const shot of rawShots) {
          const buf = decodeDataUrl(shot.dataUrl);
          const outFile = !multi && opts.outputPath && !opts.contactSheet
            ? path.resolve(opts.outputPath)
            : path.join(baseDir, `${stem}-${shot.view}.${ext}`);
          await fs.promises.writeFile(outFile, buf);
          const item: RenderedImage = {
            view: shot.view,
            path: outFile,
            width: shot.width,
            height: shot.height,
            mimeType,
            bytes: buf.length,
            ...(opts.includeData ? { base64: buf.toString('base64') } : {}),
          };
          if (wantInlineOpt && !res.sheet) {
            const maxSize = opts.inlineMaxSize ?? (rawShots.length > 1 ? 768 : 1024);
            const byteBudget = rawShots.length > 1 ? MULTI_INLINE_MAX_BYTES : SINGLE_INLINE_MAX_BYTES;
            const inline = await this.maybeBuildInlinePreview(shot.dataUrl, item, {
              maxSize,
              format: inlineFormat,
              byteBudget,
              background: opts.background,
            });
            if (inline) item.inline = inline;
          }
          images.push(item);
        }

        let sheet: RenderedImage | undefined;
        if (res.sheet) {
          const buf = decodeDataUrl(res.sheet.dataUrl);
          const sheetFile = opts.outputPath
            ? path.resolve(opts.outputPath)
            : path.join(baseDir, `${stem}-sheet.${ext}`);
          await fs.promises.writeFile(sheetFile, buf);
          sheet = {
            view: 'sheet',
            path: sheetFile,
            width: res.sheet.width,
            height: res.sheet.height,
            mimeType,
            bytes: buf.length,
            ...(opts.includeData ? { base64: buf.toString('base64') } : {}),
          };
          if (wantInlineOpt) {
            const maxSize = opts.inlineMaxSize ?? 1280;
            const inline = await this.maybeBuildInlinePreview(res.sheet.dataUrl, sheet, {
              maxSize,
              format: inlineFormat,
              byteBudget: SINGLE_INLINE_MAX_BYTES,
              background: opts.background,
            });
            if (inline) sheet.inline = inline;
          }
        }

        return { file: slot.file, format: slot.format, images, ...(sheet ? { sheet } : {}), meta: res.meta ?? null,
          ...(res.mapView ? { mapView: res.mapView } : {}),
          ...(res.backfacePercent ? { backfacePercent: res.backfacePercent } : {}),
        };
      } finally {
        await attMount.cleanup();
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  turntable(opts: RenderTurntableOptions): Promise<RenderTurntableResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const { slot, summary, cleanup } = await this.mountFile(opts.file, { frame: opts.frame, viewLayer: opts.viewLayer });
      try {
        const size = Math.max(128, Math.min(1024, Math.round(opts.size ?? 480)));
        const frames = Math.max(8, Math.min(72, Math.round(opts.frames ?? 30)));
        const turnOpts = {
          size,
          frames,
          animation: opts.animation ?? null,
          animationTime: opts.animationTime ?? null,
          only: opts.only ?? null,
          hide: opts.hide ?? null,
        };
        const res = await this.withWebglFallback(async () => {
          const out = await this.evalJs(`window.__captureTurntable(${JSON.stringify(summary)}, ${JSON.stringify(turnOpts)})`);
          if (!out?.ok || !out.base64) throw new Error(out?.error || 'Turntable render failed.');
          return out;
        });
        const mjpeg = Buffer.from(res.base64, 'base64');
        this.tempDir ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-render-work-'));
        const mjpegFile = path.join(this.tempDir, `turntable-${slot.id}.mjpeg`);
        await fs.promises.writeFile(mjpegFile, mjpeg);
        const outPath = opts.outputPath
          ? path.resolve(opts.outputPath)
          : path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-shots-')), `${sanitizeStem(slot.file)}-turntable.gif`);
        await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
        const ffmpeg = resolveBinary(process.env.RUBICON_FFMPEG ?? '', 'ffmpeg');
        const filter = 'split[s0][s1];[s0]palettegen=max_colors=256:stats_mode=diff[p];[s1][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle';
        try {
          const enc = await run(ffmpeg, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'mjpeg', '-framerate', '12', '-i', mjpegFile,
            '-vf', filter, '-loop', '0', outPath,
          ], { timeoutMs: 60_000 });
          if (enc.code !== 0 || !fs.existsSync(outPath)) {
            throw new Error(`ffmpeg could not encode turntable GIF: ${enc.stderr.trim()}`);
          }
          const st = await fs.promises.stat(outPath);
          return { file: slot.file, format: slot.format, output: outPath, bytes: st.size, size, frames };
        } finally {
          await fs.promises.rm(mjpegFile, { force: true }).catch(() => {});
        }
      } finally {
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  inspect(filePath: string, opts: InspectModelOptions = {}): Promise<InspectModelResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const { slot, summary, cleanup } = await this.mountFile(filePath, { frame: opts.frame, viewLayer: opts.viewLayer });
      const attMount = await this.mountAttachments(opts.attachments);
      try {
        const inspectOpts = {
          animation: opts.animation ?? null,
          animationTime: opts.animationTime ?? null,
          attachments: attMount.payloads,
        };
        const res = await this.withWebglFallback(async () => {
          const out = await this.evalJs(`window.__inspectModel(${JSON.stringify(summary)}, ${JSON.stringify(inspectOpts)})`);
          if (!out?.ok) throw new Error(out?.error || '3D model inspection failed.');
          return out;
        });
        return { file: slot.file, format: slot.format, size: slot.size, meta: res.meta ?? null, ...(slot.build ? { build: slot.build } : {}) };
      } finally {
        await attMount.cleanup();
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  /** Measures distances, sizes, girths, and gaps on a posed model (with optional attachments). Needs no WebGL. */
  measure(opts: MeasureModelOptions): Promise<MeasureModelResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      if (!Array.isArray(opts.measurements) || !opts.measurements.length) {
        throw new Error('measure requires at least one measurement.');
      }
      const { slot, summary, cleanup } = await this.mountFile(opts.file, { frame: opts.frame, viewLayer: opts.viewLayer });
      const attMount = await this.mountAttachments(opts.attachments);
      try {
        const measureOpts = {
          animation: opts.animation ?? null,
          animationTime: opts.animationTime ?? null,
          hide: opts.hide ?? null,
          attachments: attMount.payloads,
          measurements: opts.measurements,
          names: !!opts.names,
        };
        await this.ensureBrowser();
        const out = await this.evalJs(`window.__measureModel(${JSON.stringify(summary)}, ${JSON.stringify(measureOpts)})`);
        if (!out?.ok) throw new Error(out?.error || '3D model measurement failed.');
        const { ok: _ok, ...rest } = out;
        return { file: slot.file, format: slot.format, ...rest } as MeasureModelResult;
      } finally {
        await attMount.cleanup();
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  /** Bends a flat-modelled plate so it follows the posed body at a set distance, and writes it as a GLB. */
  fitPlate(opts: FitPlateOptions): Promise<FitPlateResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      if (!opts.outputPath || path.extname(opts.outputPath).toLowerCase() !== '.glb') {
        throw new Error('fit needs an output path ending in .glb.');
      }
      refuseInput(opts.outputPath, [opts.file, opts.plate.file]);
      const { slot, summary, cleanup } = await this.mountFile(opts.file, { frame: opts.frame, viewLayer: opts.viewLayer });
      const attMount = await this.mountAttachments([opts.plate]);
      try {
        const fitOpts = {
          plate: attMount.payloads[0],
          animation: opts.animation ?? null,
          animationTime: opts.animationTime ?? null,
          hide: opts.hide ?? null,
          body: opts.body ?? null,
          offset: opts.offset,
          outward: opts.outward ?? 'auto',
          curve: opts.curve,
          smooth: opts.smooth,
          grid: opts.grid,
          maxEdge: opts.maxEdge,
          keepSize: opts.keepSize,
          reach: opts.reach,
        };
        await this.ensureBrowser();
        const out = await this.evalJs(`window.__fitPlate(${JSON.stringify(summary)}, ${JSON.stringify(fitOpts)})`);
        if (!out?.ok) throw new Error(out?.error || 'Plate fit failed.');
        const posBuf = Buffer.from(out.positions, 'base64');
        const idxBuf = Buffer.from(out.indices, 'base64');
        const positions = new Float32Array(posBuf.buffer, posBuf.byteOffset, posBuf.byteLength / 4);
        const indices = new Uint32Array(idxBuf.buffer, idxBuf.byteOffset, idxBuf.byteLength / 4);
        const output = path.resolve(opts.outputPath);
        const bytes = await writeGlb(output, positions.slice(), indices.slice(), {
          name: sanitizeStem(output),
          color: out.material?.color,
          metallic: out.material?.metallic,
          roughness: out.material?.roughness,
        });
        const st = out.stats;
        const notes: string[] = [];
        if (out.check.overlapping) notes.push(`NOT GOOD: the fitted plate still lies ${out.check.overlapDepth} behind the body's surface somewhere. Fit in a pose where nothing else is in front of this body part, or use "hide".`);
        else notes.push(`Clears the body everywhere by at least ${out.check.minGap} (asked for ${st.offset}; measured to within ${out.check.tolerance}).`);
        if (!st.watertight) notes.push(st.watertightBefore ? 'NOT GOOD: the plate is no longer watertight.' : 'The plate was not watertight to begin with and still is not.');
        else notes.push('Watertight.');
        if (st.selfOverlapRisk) notes.push(`NOT GOOD: the bend (radius ${st.tightestBendRadius}) is tighter than the plate is thick (${st.thickness}), so its outer faces may fold into each other. Use a thinner plate, curve "quadratic" or a larger "smooth".`);
        if (st.curve === 'smooth' && st.tightestBendRadius !== null && st.tightestBendRadius < Math.max(...st.footprint)) notes.push(`The bend is uneven (tightest radius ${st.tightestBendRadius}), so it may look wavy: raise "smooth" or use curve "quadratic".`);
        if (st.standOff.max > Math.max(4 * st.offset, 0.02)) notes.push(`The surface is one smooth sheet, so it stands off the body by up to ${st.standOff.max} where the body dips (about ${st.standOff.mean} on average). For a closer follow use curve "smooth" with a small "smooth" value, at the cost of a less even bend.`);
        if (st.coveragePercent < 85) notes.push(`Only ${st.coveragePercent}% of the plate lies over the body; the rest continues the same curve past its edge.`);
        if (st.steepestDegrees > 55) notes.push(`The plate wraps steeply (up to ${st.steepestDegrees} degrees from its flat position); split it into two plates for a cleaner result.`);
        notes.push('UVs, textures and vertex colours of the source plate are not carried over; the result has one plain material.');
        return {
          file: slot.file,
          plate: path.resolve(opts.plate.file),
          output,
          bytes,
          animation: out.animation,
          outward: out.outward,
          stats: st,
          check: out.check,
          quality: notes.join(' '),
        };
      } finally {
        await attMount.cleanup();
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  /** Builds a plate of flat facets that wraps a limb of the posed body, as a Bob script and a GLB. */
  async wrapPlate(opts: WrapPlateOptions): Promise<WrapPlateResult> {
    const output = path.resolve(opts.outputPath ?? '');
    if (path.extname(output).toLowerCase() !== '.glb') throw new Error('wrap needs an output path ending in .glb.');
    const script = output.replace(/\.glb$/i, '.pipe');
    for (const out of [output, script]) refuseInput(out, [opts.file]);
    checkScriptFree(script);
    if (fs.existsSync(output) && !fs.existsSync(script)) {
      throw new Error(`${path.basename(output)} is already there and was not made by this tool. Choose another output_path, or move that file away.`);
    }
    const outlines = readOutlines(opts.outline);
    const gap = opts.gap ?? 0.005;
    const thickness = opts.thickness ?? 0.004;
    if (!(gap >= 0)) throw new Error('"gap" must be 0 or more.');
    if (!(thickness > 0)) throw new Error('"thickness" must be more than 0.');
    const start = opts.start ?? 0.1;
    const end = opts.end ?? 0.9;
    if (!(end > start) || start < -1 || end > 2) throw new Error('"start" and "end" are fractions of the centre line, with start before end.');
    const rows = opts.rows ?? 2;
    if (!Number.isInteger(rows) || rows < 1 || rows > 12) throw new Error('"rows" must be 1 to 12.');
    const rowAt = [...(opts.rowAt ?? [])].sort((a, b) => a - b);
    if (rowAt.length > 11 || rowAt.some((f, i) => !(f > (i ? rowAt[i - 1] : start) && f < end))) {
      throw new Error('"row_at" needs up to 11 different fractions between start and end.');
    }

    const limb = await this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const { slot, summary, cleanup } = await this.mountFile(opts.file, { frame: opts.frame, viewLayer: opts.viewLayer });
      try {
        await this.ensureBrowser();
        const pageOpts = {
          bone: opts.bone ?? null, toBone: opts.toBone ?? null, from: opts.from ?? null, to: opts.to ?? null,
          start, end, facing: opts.facing ?? 'front', arc: opts.arc ?? 180, gap, thickness,
          facets: opts.facets ?? 12, facetAngles: opts.facetAngles ?? null, rows, rowAt,
          bones: opts.bones ?? null, reach: opts.reach ?? null, body: opts.body ?? null, hide: opts.hide ?? null,
          animation: opts.animation ?? null, animationTime: opts.animationTime ?? null,
        };
        const out = await this.evalJs(`window.__wrapLimb(${JSON.stringify(summary)}, ${JSON.stringify(pageOpts)})`);
        if (!out?.ok) throw new Error(out?.error || 'Wrapping failed.');
        return { ...out, file: slot.file };
      } finally {
        await cleanup();
        this.bumpIdle();
      }
    });

    // Lengths in the answer: five digits of the limb's own size.
    const fine = 10 ** (Math.floor(Math.log10(limb.line.length)) - 4);
    const round = (x: number, step = fine) => Number((Math.round(x / step) * step).toPrecision(9));
    const pipe = wrapPlateScript(limb as WrapShell, {
      name: 'plate',
      color: colorToRgb(opts.color as string | undefined, [0.55, 0.57, 0.6]),
      outlines,
      about: [
        `${limb.angles.length} facets round the limb, ${limb.stations.length - 1} row(s) along it, ${thickness} thick, ${gap} from the body.`,
        '_outer and _inner are the same facets, moved out along their own normals, so the thickness is even.',
      ],
    });
    await fs.promises.mkdir(path.dirname(output), { recursive: true });
    // Built under another name first: a plate that fails leaves the last good one alone.
    const fresh = output.replace(/\.glb$/i, `.${randomBytes(4).toString('hex')}.tmp.glb`);
    let part;
    try {
      // Not `solid`: an outline may leave several pieces, which that refuses.
      const built = await evalBobPipe({ pipe, outGlb: fresh });
      if (!built.ok) throw new Error(`The plate could not be built: ${built.error ?? 'unknown error'}`);
      part = Object.values(built.parts)[0];
      if (part && part.volume > 0 && !part.watertight) throw new Error(`The plate has a hole: ${built.log.join(' ') || 'move the outline a little'}`);
      if (!part || !(part.volume > 0)) throw new Error('Nothing of the plate is left inside the outline. Its points are in the plate\'s own space: see "outline" in the description.');
      await fs.promises.rename(fresh, output);
      await fs.promises.writeFile(script, pipe, 'utf8');
    } finally {
      await fs.promises.rm(fresh, { force: true }).catch(() => {});
    }

    const attachment: ModelAttachment = {
      file: output,
      name: 'plate',
      ...(limb.attachment.bone ? { bone: limb.attachment.bone } : {}),
      position: limb.attachment.position.map((x: number) => Number(x.toPrecision(9))),
      rotation: limb.attachment.rotation.map((x: number) => round(x, 1e-6)),
    };
    const measured = await this.measure({
      file: opts.file,
      attachments: [{ ...attachment, name: '__new_plate__' }],
      hide: opts.hide,
      animation: opts.animation,
      animationTime: opts.animationTime,
      frame: opts.frame,
      viewLayer: opts.viewLayer,
      measurements: [{ type: 'clearance', a: '__new_plate__' }],
    });
    const check = measured.results[0] as any;
    const standOff = limb.standOff && {
      least: round(limb.standOff.least), mean: round(limb.standOff.mean), most: round(limb.standOff.most),
    };
    const notes: string[] = [];
    if (!check.ok) notes.push(`The gap could not be checked: ${check.error}`);
    else if (check.overlapping && check.overlapDepth <= (limb.radius as number) * 2e-4) notes.push('Touches the body and does not run into it.');
    else if (check.overlapping) notes.push(`NOT GOOD: the plate runs into the model by ${check.overlapDepth} (at ${JSON.stringify(check.overlapPoints?.a ?? null)}). The surface it was fitted to is clear, so this is a neighbouring part, or something worn or held: shorten the plate with start / end, narrow "arc", cut it with "outline", or put what is in the way in "hide".`);
    else notes.push(`Clears the body everywhere by at least ${check.minGap} (asked for ${gap}; measured to within ${check.tolerance}).`);
    if (check.ok && !check.overlapping && check.minGap < gap * 0.95) notes.push('Something other than this limb is nearer than the gap you asked for: a neighbouring part, or something worn or held.');
    notes.push('Watertight, flat facets, the same thickness everywhere.');
    if (part.components > 1) notes.push(`The outline leaves ${part.components} separate pieces.`);
    if (standOff && standOff.most > Math.max(4 * gap, 0.05 * limb.line.length)) notes.push(`The inside stands up to ${standOff.most} off the limb where the limb is hollow or changes width. More "rows" or "facets" follow it closer.`);
    notes.push(...limb.notes);
    if (!attachment.bone && opts.hide?.length) notes.push('Without "bone" its place counts from the middle of what is visible: attach it with the same "hide", or give a bone.');
    const [min, max] = [part.bbox_min, part.bbox_max];
    return {
      file: limb.file,
      output,
      script,
      bytes: (await fs.promises.stat(output)).size,
      animation: limb.animation,
      attachment,
      size: {
        along: [round(min[2]), round(max[2])],
        side: [round(min[0]), round(max[0])],
        out: [round(-max[1]), round(-min[1])],
        directions: { along: limb.axis.map((x: number) => round(x, 1e-3)), side: limb.side.map((x: number) => round(x, 1e-3)), out: limb.facing.map((x: number) => round(x, 1e-3)) },
      },
      limb: {
        ...(limb.line.bone ? { bone: limb.line.bone } : {}),
        ...(limb.line.toBone ? { toBone: limb.line.toBone } : {}),
        length: round(limb.line.length),
        ...(limb.bones ? { bones: limb.bones } : {}),
        facetAngles: limb.angles.map((a: number) => round(a, 0.01)),
        creases: limb.stations.slice(1, -1).map((s: number) => round(s / limb.line.length, 1e-4)),
        arc: limb.arc,
        arcDirections: limb.arcDirections,
      },
      thickness,
      standOff,
      check,
      facing: limb.facing.map((x: number) => round(x)),
      quality: notes.join(' '),
    };
  }

  compare(opts: CompareModelsOptions): Promise<CompareModelsResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      if (!Array.isArray(opts.models) || opts.models.length < 2) {
        throw new Error('compare requires at least 2 models.');
      }
      if (opts.models.length > 8) {
        throw new Error('compare supports at most 8 models in one call.');
      }
      const mounted: {
        entry: CompareModelEntry;
        slot: MountedModel;
        summary: object;
        cleanup: () => Promise<void>;
        attPayloads: object[];
        attCleanup: () => Promise<void>;
      }[] = [];
      try {
        for (const entry of opts.models) {
          const m = await this.mountFile(entry.file, { frame: entry.frame, viewLayer: entry.viewLayer });
          const attMount = await this.mountAttachments(entry.attachments);
          mounted.push({ entry, ...m, attPayloads: attMount.payloads, attCleanup: attMount.cleanup });
        }
        const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
        const ext = format === 'jpeg' ? 'jpg' : 'png';
        const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
        const payloadEntries = mounted.map(({ entry, slot, summary, attPayloads }) => ({
          model: summary,
          label: entry.label?.trim() || path.basename(slot.file, path.extname(slot.file)),
          animation: entry.animation ?? null,
          animationTime: entry.animationTime ?? null,
          only: entry.only ?? null,
          hide: entry.hide ?? null,
          highlight: entry.highlight ?? null,
          highlightDim: entry.highlightDim ?? 0.28,
          exposure: entry.exposure ?? null,
          scale: entry.scale ?? 1,
          attachments: attPayloads,
        }));
        const compareOpts = {
          views: opts.views?.length ? opts.views : ['front'],
          width: opts.width,
          height: opts.height,
          ortho: opts.ortho !== false,
          margin: opts.margin,
          groundLine: opts.groundLine !== false,
          heightLines: opts.heightLines ?? false,
          unit: opts.unit ?? 'm',
          outlineOverlay: opts.outlineOverlay ?? false,
          labels: opts.labels !== false,
          format,
          quality: opts.quality,
          background: opts.background ?? null,
          wireframe: !!opts.wireframe,
          rig: !!opts.rig,
          grid: !!opts.grid,
        };
        const res = await this.withWebglFallback(async () => {
          const out = await this.evalJs(`window.__compareModels(${JSON.stringify(payloadEntries)}, ${JSON.stringify(compareOpts)})`);
          if (!out?.ok) throw new Error(out?.error || '3D model comparison failed.');
          return out;
        });

        const buf = decodeDataUrl(res.dataUrl);
        const outPath = opts.outputPath
          ? path.resolve(opts.outputPath)
          : path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-compare-')), `compare-${sanitizeStem(mounted[0].slot.file)}.${ext}`);
        await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
        await fs.promises.writeFile(outPath, buf);

        const image: RenderedImage = {
          view: 'compare',
          path: outPath,
          width: res.width,
          height: res.height,
          mimeType,
          bytes: buf.length,
          ...(opts.includeData ? { base64: buf.toString('base64') } : {}),
        };
        const wantInlineOpt = Boolean(opts.includeData && (opts.inlineFormat !== undefined || opts.inlineMaxSize !== undefined));
        if (wantInlineOpt) {
          const inline = await this.maybeBuildInlinePreview(res.dataUrl, image, {
            maxSize: opts.inlineMaxSize ?? 1280,
            format: opts.inlineFormat ?? 'auto',
            byteBudget: SINGLE_INLINE_MAX_BYTES,
            background: opts.background,
          });
          if (inline) image.inline = inline;
        }

        const models = (res.models as any[]).map((m, idx) => ({
          ...m,
          file: mounted[idx].slot.file,
          format: mounted[idx].slot.format,
        }));
        return {
          image,
          views: res.views,
          models,
          sharedScale: res.sharedScale,
          ...(res.heightLines ? { heightLines: res.heightLines } : {}),
          ...(res.outlineOverlay ? { outlineOverlay: res.outlineOverlay } : {}),
        };
      } finally {
        for (const m of mounted) {
          await m.attCleanup();
          await m.cleanup();
        }
        this.bumpIdle();
      }
    });
  }

  /** Compares the posed model's outline with a figure taken out of a picture, both at the same height. */
  compareDrawing(opts: CompareDrawingOptions): Promise<CompareDrawingResult> {
    return this.runSerialized(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const picture = await checkPicture(opts.drawing);
      const { slot, summary, cleanup } = await this.mountFile(opts.file, { frame: opts.frame, viewLayer: opts.viewLayer });
      const pictureId = this.nextSlot++;
      let attCleanup = async () => {};
      try {
        const attMount = await this.mountAttachments(opts.attachments);
        attCleanup = attMount.cleanup;
        const name = path.basename(picture.file);
        this.mounted.set(pictureId, { id: pictureId, file: picture.file, dir: path.dirname(picture.file), format: 'picture', size: 0, name });
        const entry = {
          model: summary,
          label: path.basename(slot.file, path.extname(slot.file)),
          animation: opts.animation ?? null,
          animationTime: opts.animationTime ?? null,
          only: opts.only ?? null,
          hide: opts.hide ?? null,
          scale: opts.scale ?? 1,
          attachments: attMount.payloads,
        };
        const { file: _f, drawing: _d, attachments: _a, outputPath: _o, includeData: _i, inlineMaxSize: _m, ...rest } = opts;
        const res = await this.withWebglFallback(async () => {
          const out = await this.evalJs(`window.__compareDrawing(${JSON.stringify(entry)}, ${JSON.stringify(`/api/models/${pictureId}/files/${encodeURIComponent(name)}`)}, ${JSON.stringify(rest)})`);
          if (!out?.ok) throw new Error(out?.error || 'Comparison with the drawing failed.');
          return out;
        });
        const { ok: _ok, dataUrl, width, sheetHeight, view, model, drawing, ...values } = res;
        const jpeg = opts.format === 'jpeg';
        const buf = decodeDataUrl(dataUrl);
        const outPath = opts.outputPath
          ? path.resolve(opts.outputPath)
          : path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rubicon-compare-')), `drawing-${sanitizeStem(slot.file)}.${jpeg ? 'jpg' : 'png'}`);
        await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
        await fs.promises.writeFile(outPath, buf);
        const image: RenderedImage = {
          view: 'compare', path: outPath, width, height: sheetHeight, mimeType: jpeg ? 'image/jpeg' : 'image/png', bytes: buf.length,
          ...(opts.includeData ? { base64: buf.toString('base64') } : {}),
        };
        if (opts.includeData) {
          const inline = await this.maybeBuildInlinePreview(dataUrl, image, { maxSize: opts.inlineMaxSize ?? 1280, format: 'auto', byteBudget: SINGLE_INLINE_MAX_BYTES });
          if (inline) image.inline = inline;
        }
        return { image, view, ...values, model: { file: slot.file, format: slot.format, ...model }, drawing: { file: picture.file, ...drawing } } as CompareDrawingResult;
      } finally {
        this.mounted.delete(pictureId);
        await attCleanup();
        await cleanup();
        this.bumpIdle();
      }
    });
  }

  private async closeBrowser() {
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.webglMode = null;
    this.webglRenderer = '';
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      this.child.kill();
      await Promise.race([once(this.child, 'close').catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      if (this.child.exitCode === null) try { this.child.kill('SIGKILL'); } catch {}
    }
    this.child = null;
    if (this.profileDir) {
      await fs.promises.rm(this.profileDir, { recursive: true, force: true }).catch(() => {});
      this.profileDir = null;
    }
  }

  private closeServer() {
    this.server?.close();
    this.server = null;
    this.origin = null;
  }

  async close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await this.closeBrowser();
    this.closeServer();
    this.blendCache.clear();
    if (this.tempDir) {
      await fs.promises.rm(this.tempDir, { recursive: true, force: true }).catch(() => {});
      this.tempDir = null;
    }
  }
}

/** One-shot helper: renders snapshots of a local 3D model file and closes the headless browser. */
export async function renderModelFile(opts: RenderModelOptions): Promise<RenderModelResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.render(opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: renders an animated 360° turntable GIF of a local 3D model file. */
export async function renderModelTurntable(opts: RenderTurntableOptions): Promise<RenderTurntableResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.turntable(opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: inspects geometry, bounds, rig, and animations of a local 3D model file. */
export async function inspectModelFile(file: string, opts: InspectModelOptions = {}): Promise<InspectModelResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.inspect(file, opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: renders a shared-scale orthographic side-by-side comparison of 2+ 3D models. */
export async function compareModelFiles(opts: CompareModelsOptions): Promise<CompareModelsResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.compare(opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: measures a posed local 3D model file. */
export async function measureModelFile(opts: MeasureModelOptions): Promise<MeasureModelResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.measure(opts);
  } finally {
    await session.close();
  }
}

/** One-shot helper: compares a posed local 3D model with a figure in a picture. */
export async function compareDrawingFile(opts: CompareDrawingOptions): Promise<CompareDrawingResult> {
  const session = new ModelRenderSession({ idleMs: 0 });
  try {
    return await session.compareDrawing(opts);
  } finally {
    await session.close();
  }
}

const CLI_HELP = `Usage: node src/model-render.ts <model-file> [options]

Render studio-lit PNG/JPEG snapshots, multi-angle contact sheets, or 360° turntable GIFs
of any local 3D model (.glb, .gltf, .obj, .stl, .ply, .fbx, .dae, .3mf, .usdz, .blend, ...).

Options:
  -o, --out <path>          Output file path (single view, contact sheet, or turntable GIF)
      --out-dir <dir>       Output directory when rendering multiple views
      --views <list>        Comma-separated views: iso,front,back,left,right,top,bottom,iso-back
      --sheet               Also composite a labeled multi-angle contact sheet image
      --layout <grid|row>   Contact sheet layout: "grid" (default) or "row" (horizontal strip)
      --columns <n>         Contact sheet column count override
      --no-labels           Omit text view labels on contact sheet tiles
      --size <px>           Square output size in pixels (default: 1024)
      --width <px>          Output width in pixels (128-4096)
      --height <px>         Output height in pixels (128-4096)
      --azimuth <deg>       Custom camera azimuth in degrees (overrides --views)
      --elevation <deg>     Custom camera elevation in degrees (default: 24)
      --focus <names>       Comma-separated mesh/node names or substrings to frame tightly
      --y-range <min,max>   Normalized vertical slice (0..1, e.g. 0.45,0.65) to frame tightly
      --target <x,y,z>      Explicit camera look-at target in model space
      --zoom <factor>       Camera zoom multiplier (e.g. 2.0 = 2x closer)
      --only <names>        Only render meshes/objects matching these names or substrings
      --hide <names>        Hide meshes/objects matching these names or substrings
      --highlight <names>   Highlight matching meshes/objects while the rest goes dark & plain
      --highlight-color <c> Optional accent hex color on highlighted meshes (e.g. #ffaa22)
      --map <name>          Show one texture map alone, unlit: ${MAP_VIEWS.join(', ')}
      --backfaces           Paint triangles seen from behind magenta
      --ortho               Use an orthographic camera (level cardinal views, zero perspective distortion)
      --margin <frac>       Fractional margin on each side of the posed silhouette (default: 0.05)
      --exposure <factor>   Tone-mapping exposure multiplier (0.1-4.0, default: 1.0)
      --frame <n>           Blender .blend timeline frame to evaluate before exporting
      --view-layer <name>   Blender .blend view layer name to export visible objects from
      --format <png|jpeg>   Image format (default: png)
      --wireframe           Draw wireframe overlay
      --rig                 Show X-ray armature/bone overlay
      --grid                Show studio floor grid
      --bg <color>          Background hex color (e.g. #ffffff) or "transparent" (PNG)
      --animation <name|i>  Select an animation or pose clip by name or 0-based index
      --animation-time <s>  Seek animation clip to timestamp in seconds
      --turntable           Render an animated 360° turntable GIF instead of still shots. With --animation-time it
                            holds that moment of the clip still instead of playing it
      --frames <n>          Turntable frame count (8-72, default: 30)
      --inspect             Print geometry/bounds/mesh/rig/animation metadata without rendering images
      --measure <json>      Measure instead of rendering: a JSON list of measurements (repeatable), printed as JSON.
                            Works with --animation, --animation-time and --hide. Types:
${MEASUREMENT_HELP.split('\n').map((l) => `                              ${l}`).join('\n')}
      --names               With --measure: also list every mesh name
${DRAWING_CLI_HELP}
      --json                Print machine-readable JSON output
  -h, --help                Show this help message and exit
`;

function parseCsvList(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function parseNumberTuple(raw: string, expected: number, flag: string): number[] {
  const nums = raw.split(',').map((s) => Number(s.trim()));
  if (nums.length !== expected || !nums.every((n) => Number.isFinite(n))) {
    throw new Error(`Invalid ${flag} "${raw}". Expected ${expected} comma-separated numbers.`);
  }
  return nums;
}

async function runCli(argv: string[]) {
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(CLI_HELP);
    return;
  }
  let file = '';
  let outputPath: string | undefined;
  let outputDir: string | undefined;
  let views: ViewSpec[] | undefined;
  let contactSheet = false;
  let layout: 'grid' | 'row' | undefined;
  let columns: number | undefined;
  let labels = true;
  let width: number | undefined;
  let height: number | undefined;
  let azimuth: number | undefined;
  let elevation: number | undefined;
  let focus: string[] | undefined;
  let yRange: [number, number] | undefined;
  let target: [number, number, number] | undefined;
  let zoom: number | undefined;
  let only: string[] | undefined;
  let hide: string[] | undefined;
  let highlight: string[] | undefined;
  let highlightColor: string | undefined;
  let ortho = false;
  let mapView: MapView | undefined;
  let backfaces = false;
  let margin: number | undefined;
  let exposure: number | undefined;
  let frame: number | undefined;
  let viewLayer: string | undefined;
  let format: 'png' | 'jpeg' = 'png';
  let wireframe = false;
  let rig = false;
  let grid = false;
  let background: string | undefined;
  let animation: string | number | undefined;
  let animationTime: number | undefined;
  let turntable = false;
  let frames: number | undefined;
  let inspect = false;
  let json = false;
  let measurements: ModelMeasurement[] | undefined;
  let names = false;
  let drawing: string | undefined;
  let drawingSettings: Record<string, unknown> = {};

  const nextVal = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`Option ${flag} requires a value.`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') { outputPath = nextVal(i++, a); continue; }
    if (a === '--out-dir') { outputDir = nextVal(i++, a); continue; }
    if (a === '--views') { views = parseCsvList(nextVal(i++, a)); continue; }
    if (a === '--sheet' || a === '--contact-sheet') { contactSheet = true; continue; }
    if (a === '--layout') {
      const v = nextVal(i++, a).toLowerCase();
      if (v !== 'grid' && v !== 'row') throw new Error(`Invalid layout "${v}". Use grid or row.`);
      layout = v;
      continue;
    }
    if (a === '--columns') { columns = Number(nextVal(i++, a)); continue; }
    if (a === '--no-labels') { labels = false; continue; }
    if (a === '--size') { const n = Number(nextVal(i++, a)); width = n; height = n; continue; }
    if (a === '--width') { width = Number(nextVal(i++, a)); continue; }
    if (a === '--height') { height = Number(nextVal(i++, a)); continue; }
    if (a === '--azimuth') { azimuth = Number(nextVal(i++, a)); continue; }
    if (a === '--elevation') { elevation = Number(nextVal(i++, a)); continue; }
    if (a === '--focus') { focus = [...(focus ?? []), ...parseCsvList(nextVal(i++, a))]; continue; }
    if (a === '--y-range') {
      const [lo, hi] = parseNumberTuple(nextVal(i++, a), 2, a);
      yRange = [lo, hi];
      continue;
    }
    if (a === '--target') {
      const [x, y, z] = parseNumberTuple(nextVal(i++, a), 3, a);
      target = [x, y, z];
      continue;
    }
    if (a === '--zoom') { zoom = Number(nextVal(i++, a)); continue; }
    if (a === '--only') { only = [...(only ?? []), ...parseCsvList(nextVal(i++, a))]; continue; }
    if (a === '--hide') { hide = [...(hide ?? []), ...parseCsvList(nextVal(i++, a))]; continue; }
    if (a === '--highlight') { highlight = [...(highlight ?? []), ...parseCsvList(nextVal(i++, a))]; continue; }
    if (a === '--highlight-color') { highlightColor = nextVal(i++, a); continue; }
    if (a === '--map') {
      const v = nextVal(i++, a) as MapView;
      if (!MAP_VIEWS.includes(v)) throw new Error(`Invalid map "${v}". Use one of: ${MAP_VIEWS.join(', ')}.`);
      mapView = v;
      continue;
    }
    if (a === '--backfaces') { backfaces = true; continue; }
    if (a === '--ortho') { ortho = true; continue; }
    if (a === '--margin') { margin = Number(nextVal(i++, a)); continue; }
    if (a === '--exposure') { exposure = Number(nextVal(i++, a)); continue; }
    if (a === '--frame') { frame = Number(nextVal(i++, a)); continue; }
    if (a === '--view-layer') { viewLayer = nextVal(i++, a); continue; }
    if (a === '--format') {
      const f = nextVal(i++, a).toLowerCase();
      if (f !== 'png' && f !== 'jpeg' && f !== 'jpg') throw new Error(`Invalid format "${f}". Use png or jpeg.`);
      format = f === 'jpg' ? 'jpeg' : f;
      continue;
    }
    if (a === '--wireframe') { wireframe = true; continue; }
    if (a === '--rig') { rig = true; continue; }
    if (a === '--grid') { grid = true; continue; }
    if (a === '--bg' || a === '--background') { background = nextVal(i++, a); continue; }
    if (a === '--animation' || a === '--pose') { animation = nextVal(i++, a); continue; }
    if (a === '--animation-time') { animationTime = Number(nextVal(i++, a)); continue; }
    if (a === '--turntable') { turntable = true; continue; }
    if (a === '--frames') { frames = Number(nextVal(i++, a)); continue; }
    if (a === '--inspect') { inspect = true; continue; }
    if (a === '--measure') {
      let parsed: unknown;
      try { parsed = JSON.parse(nextVal(i++, a)); } catch { throw new Error('--measure needs valid JSON, e.g. \'[{"type":"size","mesh":"body"}]\'.'); }
      measurements = [...(measurements ?? []), ...(Array.isArray(parsed) ? parsed : [parsed]) as ModelMeasurement[]];
      continue;
    }
    if (a === '--names') { names = true; continue; }
    if (a === '--drawing') { drawing = nextVal(i++, a); continue; }
    if (a === '--options') {
      let parsed: unknown;
      try { parsed = JSON.parse(nextVal(i++, a)); } catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('--options needs a JSON object, e.g. \'{"mirror":true}\'.');
      drawingSettings = parsed as Record<string, unknown>;
      checkDrawingSettings(drawingSettings);
      continue;
    }
    if (a === '--json') { json = true; continue; }
    if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    if (!file) file = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!file) throw new Error('Specify a 3D model file path.');

  if (!inspect && !measurements) {
    // The turn ends with this process.
    await heavyTurn(drawing ? 'compare_3d_to_drawing' : turntable ? 'render_3d_turntable' : 'render_3d_model', { path: file },
      { onWait: (reason) => console.error(reason) });
  }

  if (drawing) {
    if (views && views.length > 1) throw new Error('--drawing compares one view; give a single name in --views.');
    const view = views?.[0] ?? (azimuth !== undefined || elevation !== undefined ? { azimuth: azimuth ?? 0, elevation: elevation ?? 0 } : undefined);
    const out = await compareDrawingFile(drawingOptions({
      view, animation, animation_time: animationTime, only, hide, height, frame, view_layer: viewLayer, format, output_path: outputPath,
      ...drawingSettings, path: file, drawing,
    }));
    if (json) console.log(JSON.stringify(out));
    else {
      console.log(`Picture: ${out.image.path} (${out.image.width}x${out.image.height})`);
      console.log(`Overlap: ${(out.overlap * 100).toFixed(1)}% (drawing moved ${out.shift.percent}% of the height sideways)`);
      out.differences.forEach((d, i) => console.log(
        `  ${i + 1}. ${d.side}, ${(d.at.fraction * 100).toFixed(0)}% up (${d.at.metres} m): the ${d.wider} is wider by ${Math.abs(d.percent)}% of the height (${Math.abs(d.metres)} m)`,
      ));
      for (const w of out.warnings ?? []) console.log(`Warning: ${w}`);
    }
    return;
  }

  if (measurements) {
    const out = await measureModelFile({ file, measurements, animation, animationTime, hide, frame, viewLayer, names });
    console.log(JSON.stringify(out, null, json ? undefined : 2));
    return;
  }

  if (inspect) {
    const out = await inspectModelFile(file, { frame, viewLayer });
    if (json) console.log(JSON.stringify(out));
    else {
      console.log(`Model: ${out.file} (${out.format}, ${out.size} bytes)`);
      if (out.meta) {
        const { bounds, meshes, triangles, vertices, meshNames, groupNames, hasRig, boneCount, animations } = out.meta;
        console.log(`  Bounds: ${bounds.width} x ${bounds.height} x ${bounds.depth}`);
        console.log(`  Geometry: ${meshes} meshes, ${triangles} triangles, ${vertices} vertices`);
        if (meshNames?.length) {
          const shown = meshNames.slice(0, 20).join(', ');
          console.log(`  Meshes: ${shown}${meshNames.length > 20 ? `, ... (+${meshNames.length - 20} more)` : ''}`);
        }
        if (groupNames?.length) {
          const shown = groupNames.slice(0, 20).join(', ');
          console.log(`  Groups: ${shown}${groupNames.length > 20 ? `, ... (+${groupNames.length - 20} more)` : ''}`);
        }
        if (hasRig) console.log(`  Rig: ${boneCount} bones`);
        if (animations.length) console.log(`  Animations: ${animations.map((c) => `${c.name} (${c.duration}s)`).join(', ')}`);
      }
      if (out.build?.open.length) console.log(`  Not closed: ${out.build.open.join(', ')}`);
      for (const line of out.build?.messages ?? []) console.log(`  ${line}`);
    }
    return;
  }

  if (turntable) {
    const out = await renderModelTurntable({ file, outputPath, size: width, frames, animation, animationTime, only, hide, frame, viewLayer });
    if (json) console.log(JSON.stringify(out));
    else console.log(`Saved turntable GIF (${out.size}px, ${out.frames} frames, ${out.bytes} bytes): ${out.output}`);
    return;
  }

  if (azimuth !== undefined || elevation !== undefined) {
    views = [{ name: 'custom', azimuth: azimuth ?? 38, elevation: elevation ?? 24 }];
  }
  const out = await renderModelFile({
    file, outputPath, outputDir, views, contactSheet, layout, columns, labels, width, height, format,
    wireframe, rig, grid, background, animation, animationTime, focus, yRange, target, zoom, only, hide,
    highlight, highlightColor, mapView, backfaces, ortho, margin, exposure, frame, viewLayer,
  });
  if (json) {
    console.log(JSON.stringify(out));
  } else {
    if (out.sheet) console.log(`Sheet: ${out.sheet.path} (${out.sheet.width}x${out.sheet.height})`);
    for (const img of out.images) console.log(`View ${img.view}: ${img.path} (${img.width}x${img.height})`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
