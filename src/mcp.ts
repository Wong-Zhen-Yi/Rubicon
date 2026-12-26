// Zero-dependency Rubicon MCP (Model Context Protocol) stdio server for AI agents.
// Exposes:
//   - 3D Studio (Blender-style scene graph + Bob fast solid/path-tracing engine + .glb/.stl/.obj/.blend export)
//   - 3D Model Viewer/Renderer (Three.js studio snapshots, contact sheets, turntables, geometry inspection)
//   - Local Photo Studio (inspect, non-destructive edit, before/after compare, batch processing)
// Never touches Rubicon's private media library database, config, or port 8420.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  MAP_VIEWS,
  MEASUREMENT_HELP,
  ModelRenderSession,
  VIEW_PRESETS,
  type CompareModelEntry,
  type MapView,
  type ModelAttachment,
  type ModelGeometryMeta,
  type ModelMeasurement,
  type OutlineOverlaySpec,
  type ViewSpec,
} from './model-render.ts';
import {
  classifyWorkload,
  discoverPeers,
  offloadBobPipe,
  offloadViaComputerLink,
  type ExecutionTarget,
  type RouteVia,
} from './compute-link.ts';
import { defaultDataDir } from './config.ts';
import { heavyTurn, type HeavyTurnOptions } from './heavy-turn.ts';
import {
  estimateWorkloadProfile,
  JobQueue,
  type JobPriority,
  type JobQueueOptions,
  type JobRecord,
  type JobStatus,
} from './job-queue.ts';
import {
  LiveJobReporter,
  liveJobsDirFor,
  makeFileArtifact,
  type LiveJobArtifact,
  type LiveJobPart,
} from './live-jobs.ts';
import { drawingOptions, drawingTool } from './drawing-compare.ts';
import { writeModelGalleryHtml, writePhotoCompareHtml } from './mcp-html.ts';
import {
  batchEditPhotos,
  comparePhotoFiles,
  createPhotoPreview,
  editPhotoFile,
  inspectPhotoFile,
  PHOTO_PRESETS,
  type PhotoEditRecipe,
  type PhotoOutputFormat,
  type PhotoPreset,
} from './photo-edit.ts';
import { rigGlbFile, type RigSpec } from './glb-rig.ts';
import { VideoStudioManager } from './studio-video.ts';
import {
  buildStudio3DScene,
  evalBobPipe,
  exportSceneToBlend,
  findBlenderBinary,
  findBobBinary,
  preprocessBobPipe,
} from './studio3d/engine.ts';
import { buildParts, shortPartsResult } from './studio3d/parts.ts';
import { bundlePipeFiles } from './studio3d/pipe-files.ts';
import {
  applyStudio3DOp,
  compileSceneToPipe,
  createPresetScene,
  STUDIO3D_PRESETS,
  studio3dSpec,
  type Studio3DOp,
  type Studio3DPresetName,
  type Studio3DScene,
} from './studio3d/scene.ts';

const PROTOCOL_VERSION = '2024-11-05';

export const MCP_INSTRUCTIONS = [
  'Rubicon provides fast local 3D modeling/rendering, 3D model photography, non-destructive photo editing, embedded Video Studio control, a memory-aware async job queue, and Tailscale/Computer Link compute offloading.',
  'Async queue & memory safety: when running multiple 3D, animation, render, photo, or offload jobs so agents can keep working in parallel without OOM-crashing the machine, use job_submit / job_submit_batch (returns immediately), then check progress with job_list / job_status / job_wait / job_cancel. The queue automatically enforces RAM reserves (extra conservative on swapless hosts) and per-lane concurrency caps while allowing offload/light jobs to proceed without head-of-line blocking.',
  'Routing: prefer local Rubicon for small jobs—studio3d_pipe builds solids in ~3–20 ms, quick previews (<=1024x768, spp<=32, 1 frame) and photo_edit run in <2s with zero transfer overhead. Offload heavy renders (>1024x768, spp>32, multi-frame) or large photo batches (>5 files) via execution="auto" (uses RUBICON_OFFLOAD_DEVICE when set) or compute_offload_3d.',
  'One-call shortcuts: pass preview=true (or "bob"/"three") to studio3d_pipe, studio3d_create, or studio3d_edit to build and visually verify in one call; pass compare=true to photo_edit for an instant before/after preview; pass html=true to photo_compare or render_3d_model for an interactive HTML viewer ready for T3 Code html_preview.',
  'T3 Code output: visual tools return absolute file paths and a ready-to-paste `markdown` image tag (`![...](/abs/path.png)`)—embed those directly in replies.',
  'Privacy: this MCP server never touches Rubicon\'s private media library DB, config, or port 8420. Never access PIN-locked folders.',
].join('\n');

const ANNOT_READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const ANNOT_READ_NET = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const ANNOT_LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const ANNOT_HYBRID_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const ANNOT_REMOTE_EXEC = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSyncSafe(new URL('../package.json', import.meta.url))) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function readFileSyncSafe(url: URL): string {
  return fs.readFileSync(url, 'utf8');
}

const PHOTO_RECIPE_PROPERTIES = {
  crop: {
    type: 'object',
    description: 'Crop region { left, top, width, height, normalized? } in upright pixels (or 0..1 fractions when normalized: true).',
    properties: {
      left: { type: 'number' },
      top: { type: 'number' },
      width: { type: 'number' },
      height: { type: 'number' },
      normalized: { type: 'boolean' },
    },
    required: ['left', 'top', 'width', 'height'],
  },
  rotate: {
    type: 'number',
    description: 'Clockwise rotation in degrees (90/180/270 lossless transpose, or arbitrary straighten angle -180..180).',
  },
  flip_x: { type: 'boolean', description: 'Mirror horizontally.' },
  flip_y: { type: 'boolean', description: 'Mirror vertically.' },
  resize: {
    type: 'object',
    description: 'Resize target { width?, height?, fit?: "inside"|"cover"|"fill"|"pad", padColor? }.',
    properties: {
      width: { type: 'integer', minimum: 1, maximum: 16384 },
      height: { type: 'integer', minimum: 1, maximum: 16384 },
      fit: { type: 'string', enum: ['inside', 'cover', 'fill', 'pad'] },
      padColor: { type: 'string' },
    },
  },
  exposure: { type: 'number', minimum: -2, maximum: 2, description: 'Exposure adjustment in EV (-2..2).' },
  brightness: { type: 'number', minimum: -100, maximum: 100, description: 'Brightness (-100..100).' },
  contrast: { type: 'number', minimum: -100, maximum: 100, description: 'Contrast (-100..100).' },
  saturation: { type: 'number', minimum: -100, maximum: 100, description: 'Saturation (-100..100).' },
  gamma: { type: 'number', minimum: 0.2, maximum: 3.0, description: 'Gamma curve (0.2..3.0, default 1.0).' },
  temperature: { type: 'number', minimum: -100, maximum: 100, description: 'Color temperature (-100 cool to +100 warm).' },
  tint: { type: 'number', minimum: -100, maximum: 100, description: 'Color tint (-100 green to +100 magenta).' },
  highlights: { type: 'number', minimum: -100, maximum: 100, description: 'Highlights pull/lift (-100..100).' },
  shadows: { type: 'number', minimum: -100, maximum: 100, description: 'Shadows pull/lift (-100..100).' },
  hue: { type: 'number', minimum: -180, maximum: 180, description: 'Hue rotation in degrees (-180..180).' },
  auto_levels: { type: 'boolean', description: 'Normalize black and white levels automatically.' },
  sharpen: { type: 'number', minimum: 0, maximum: 100, description: 'Unsharp-mask sharpen strength (0..100).' },
  blur: { type: 'number', minimum: 0, maximum: 50, description: 'Gaussian blur sigma (0..50).' },
  denoise: { type: 'number', minimum: 0, maximum: 100, description: 'Noise reduction strength (0..100).' },
  vignette: { type: 'number', minimum: 0, maximum: 100, description: 'Vignette strength (0..100).' },
  preset: {
    type: 'string',
    enum: [...PHOTO_PRESETS],
    description: `Artistic filter preset: ${PHOTO_PRESETS.join(', ')}.`,
  },
  border: {
    type: 'object',
    properties: { width: { type: 'integer', minimum: 1, maximum: 500 }, color: { type: 'string' } },
    required: ['width'],
  },
  text: {
    type: 'object',
    description: 'Text or watermark overlay { text, position?, x?, y?, size?, color?, opacity?, boxColor? }.',
    properties: {
      text: { type: 'string' },
      position: { type: 'string', enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'] },
      x: { type: 'number' },
      y: { type: 'number' },
      size: { type: 'number' },
      color: { type: 'string' },
      opacity: { type: 'number' },
      boxColor: { type: 'string' },
    },
    required: ['text'],
  },
  format: { type: 'string', enum: ['png', 'jpeg', 'webp', 'avif'], description: 'Output image format.' },
  quality: { type: 'integer', minimum: 1, maximum: 100, description: 'Lossy encoding quality (1..100, default 92).' },
} as const;

export const QUEUEABLE_MCP_TOOLS = [
  'studio3d_pipe',
  'studio3d_build_parts',
  'studio3d_render',
  'render_3d_model',
  'compare_3d_models',
  'compare_3d_to_drawing',
  'render_3d_turntable',
  'photo_edit',
  'photo_batch',
  'photo_compare',
  'compute_offload_3d',
  'compute_run',
] as const;

const QUEUEABLE_TOOL_SET = new Set<string>(QUEUEABLE_MCP_TOOLS);

const JOB_SPEC_SCHEMA = {
  type: 'object',
  properties: {
    tool: {
      type: 'string',
      enum: [...QUEUEABLE_MCP_TOOLS],
      description: `Tool to run asynchronously in the memory-aware queue: ${QUEUEABLE_MCP_TOOLS.join(', ')}.`,
    },
    args: { type: 'object', description: 'Arguments object passed to the queued tool.' },
    label: { type: 'string', description: 'Optional human-readable label for queue listings.' },
    priority: { type: 'string', enum: ['high', 'normal', 'low'], default: 'normal' },
    timeout_ms: { type: 'integer', minimum: 1000, maximum: 3600000, description: 'Optional per-job execution timeout in milliseconds.' },
    estimated_mem_mb: { type: 'integer', minimum: 32, maximum: 65536, description: 'Optional RAM footprint override (MiB) used by the memory guard.' },
  },
  required: ['tool'],
} as const;

const ATTACHMENT_SCHEMA = {
  type: 'array',
  description: 'Optional extra 3D models (.glb, .obj, .stl, .blend, .pipe, ...) to add to the same scene, placed in character space or attached to a named bone so they follow animations and poses.',
  items: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to the extra 3D model file.' },
      name: { type: 'string', description: 'Name/tag for this attachment (used by focus, highlight, hide, and measure; defaults to filename stem).' },
      bone: { type: 'string', description: 'Optional bone or node name (or substring) on the base model to parent this attachment to so it follows the pose (e.g. "Chest", "HandR", "Head").' },
      position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Offset [x, y, z] in metres (local to bone when `bone` is set, or grounded character space when unattached).' },
      rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Euler rotation [rx, ry, rz] in degrees (XYZ order).' },
      scale: {
        oneOf: [
          { type: 'number', exclusiveMinimum: 0 },
          { type: 'array', items: { type: 'number', exclusiveMinimum: 0 }, minItems: 3, maxItems: 3 },
        ],
        description: 'Uniform scale multiplier or [sx, sy, sz] (default 1.0).',
      },
      color: { type: 'string', description: 'Optional hex color tint (e.g. "#d95f24") to make untextured prototype parts stand out.' },
      frame: { type: 'number', description: 'Optional Blender .blend timeline frame.' },
      view_layer: { type: 'string', description: 'Optional Blender .blend view layer name.' },
    },
    required: ['path'],
  },
} as const;

export const MCP_TOOLS = [
  // ---------- 3D Model Inspection & Three.js Studio Rendering ----------
  {
    name: 'render_3d_model',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Take studio-lit PNG/JPEG pictures of a local 3D model (.glb, .gltf, .obj, .stl, .ply, .fbx, .dae, .3mf, .amf, .3ds, .usdz, .wrl, .vox, .lwo, .blend, or a Bob .pipe script, which is built first) using Rubicon\'s Three.js renderer. Automatically fits the camera tightly to the posed silhouette in each view (filling ~90% of the frame with configurable margin). Supports orthographic camera (ortho=true), named angles or custom azimuth/elevation, close-ups on named meshes or bones (focus, "bone:<name>", y_range, target, zoom), hiding/filtering meshes (only, hide), dark-plain clay highlighting (highlight, highlight_color), one texture map shown alone without light (map_view: baked shadow/occlusion, base colour, roughness, normal, ...), back-facing triangles in a loud colour (backfaces), animation pose & timestamp, Blender .blend frame/view_layer, contact sheets, wireframe, X-ray rig, grid, transparent backgrounds, and optional HTML gallery (html=true).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file to photograph.' },
        views: {
          type: 'array',
          description: `Camera views to render (default: ["iso"]). Each entry is a preset (${VIEW_PRESETS.join(', ')}) or an object { "name"?: string, "azimuth": degrees, "elevation": degrees }.`,
          items: {
            oneOf: [
              { type: 'string', enum: [...VIEW_PRESETS] },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  azimuth: { type: 'number', description: 'Horizontal orbit angle in degrees (0 = front, 90 = right, 180 = back, -90 = left).' },
                  elevation: { type: 'number', description: 'Vertical elevation in degrees (-89 to 89; 24 = isometric, 85 = top).' },
                },
                required: ['azimuth', 'elevation'],
              },
            ],
          },
        },
        contact_sheet: { type: 'boolean', description: 'When true and multiple views are requested, composite all views into one contact sheet image.', default: false },
        layout: { type: 'string', enum: ['grid', 'row'], description: 'Contact sheet layout: "grid" (default) or "row" (single horizontal strip).', default: 'grid' },
        columns: { type: 'integer', minimum: 1, description: 'Optional contact sheet column count override.' },
        labels: { type: 'boolean', description: 'Draw view name badges on contact sheet tiles (default: true).', default: true },
        width: { type: 'integer', description: 'Output width in pixels (128-4096, default 1024).', minimum: 128, maximum: 4096, default: 1024 },
        height: { type: 'integer', description: 'Output height in pixels (128-4096, defaults to width).', minimum: 128, maximum: 4096 },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Disk output image format (default: "png").', default: 'png' },
        wireframe: { type: 'boolean', description: 'Draw wireframe mesh overlay.', default: false },
        rig: { type: 'boolean', description: 'Show X-ray armature/bone overlay if the model is rigged.', default: false },
        grid: { type: 'boolean', description: 'Show studio floor grid.', default: false },
        background: { type: 'string', description: 'Background hex color (e.g. "#1d2027", "#ffffff") or "transparent" (PNG only).' },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Optional animation or pose clip name, 0-based index, or "none"/"bind" for bind pose.' },
        animation_time: { type: 'number', description: 'Seek animation clip to this timestamp in seconds before capturing.' },
        ortho: { type: 'boolean', default: false, description: 'Use an orthographic camera (no perspective distortion; cardinal views use level 0° elevation).' },
        margin: { type: 'number', minimum: 0, maximum: 0.4, default: 0.05, description: 'Fractional framing margin on each side around the posed silhouette (default 0.05 -> ~90% frame fill).' },
        focus: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Mesh, group, or bone name/substring (prefix with "bone:" to force bone lookup) to frame tightly for close-up inspection while keeping surrounding meshes visible.' },
        y_range: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 2, maxItems: 2, description: 'Normalized vertical height slice [minFrac, maxFrac] (0..1) of the model to frame tightly.' },
        target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Explicit camera look-at target [x, y, z] in model space.' },
        zoom: { type: 'number', exclusiveMinimum: 0, maximum: 50, description: 'Camera zoom multiplier.' },
        only: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Only render meshes/objects matching these names or substrings.' },
        hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Hide meshes/objects matching these names or substrings.' },
        highlight: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Highlight matching meshes in their full material while all other meshes turn dark, plain matte clay so the target part stands out unmistakably.' },
        highlight_dim: { type: 'number', minimum: 0.05, maximum: 1.0, default: 0.28, description: 'Darkness factor for the plain matte rest when highlight is set (default 0.28).' },
        highlight_color: { type: 'string', description: 'Optional hex accent tint/emissive on highlighted meshes (e.g. "#ffaa22") for extra visibility on dark armor.' },
        map_view: { type: 'string', enum: [...MAP_VIEWS], description: 'Show only this texture map, without light, shadows or tone mapping, with the values stored in the file. Use it to find baked-in shadow ("ao", and "base_color" for shadow painted into the colour), a wrong roughness or a broken normal map. Meshes without the map are dark blue and are listed in the result (roughness/metallic then show their plain factor).' },
        backfaces: { oneOf: [{ type: 'boolean' }, { type: 'string' }], default: false, description: 'Paint every triangle seen from behind in magenta (or the given hex colour) and return the percent of each picture that shows one. Finds flipped faces, holes and thinned parts whose inside shows through. Works alone or with map_view.' },
        exposure: { type: 'number', minimum: 0.1, maximum: 4.0, description: 'Tone-mapping exposure multiplier (default: 1.0; lower to inspect dark matte materials).' },
        frame: { type: 'number', description: 'Blender .blend timeline frame to evaluate and freeze before exporting.' },
        view_layer: { type: 'string', description: 'Blender .blend view layer name to activate and export visible objects from.' },
        attachments: ATTACHMENT_SCHEMA,
        output_path: { type: 'string', description: 'Optional output file path (used for single-view image or contact sheet).' },
        output_dir: { type: 'string', description: 'Optional output directory for rendered images.' },
        return_images: { type: 'boolean', description: 'Include inline MCP image content blocks (default: true).', default: true },
        inline_max_size: { type: 'integer', minimum: 64, maximum: 4096, description: 'Maximum longest pixel dimension for inline MCP image previews.' },
        inline_format: { type: 'string', enum: ['auto', 'png', 'jpeg'], default: 'auto', description: 'Inline MCP preview encoding.' },
        names: { type: 'boolean', default: false, description: 'Return the full mesh, group and bone name lists even when they are longer than 30.' },
        html: { type: 'boolean', description: 'Generate a self-contained HTML gallery file ready for T3 Code html_preview.', default: false },
        html_path: { type: 'string', description: 'Optional output path for the generated HTML gallery.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'compare_3d_models',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Compare two or more 3D models side by side in one call from the same views using one shared orthographic camera scale, feet aligned on one ground line, and per-model labels. Each model can specify its own animation clip, timestamp, mesh filters (only/hide/highlight), exposure, and scale. Optional silhouette outline_overlay draws one model\'s contour over another; optional height_lines draws horizontal metric height ticks and each model\'s exact peak height.',
    inputSchema: {
      type: 'object',
      properties: {
        models: {
          type: 'array',
          minItems: 2,
          maxItems: 8,
          description: 'Two to eight models to draw side by side at one shared scale.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Path to the local 3D model file.' },
              label: { type: 'string', description: 'Column label for this model (defaults to filename stem).' },
              animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Animation clip name, 0-based index, or "none"/"bind" for bind pose.' },
              animation_time: { type: 'number', description: 'Timestamp in seconds within the animation clip.' },
              only: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Only render matching meshes/objects.' },
              hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Hide matching meshes/objects.' },
              highlight: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Highlight matching meshes while dimming all others.' },
              highlight_dim: { type: 'number', minimum: 0.05, maximum: 1.0, default: 0.28 },
              exposure: { type: 'number', minimum: 0.1, maximum: 4.0 },
              scale: { type: 'number', exclusiveMinimum: 0, default: 1.0, description: 'Optional uniform scale multiplier (default 1.0 keeps true relative scale).' },
              frame: { type: 'number', description: 'Blender .blend timeline frame.' },
              view_layer: { type: 'string', description: 'Blender .blend view layer name.' },
              attachments: ATTACHMENT_SCHEMA,
            },
            required: ['path'],
          },
        },
        views: {
          type: 'array',
          description: `Camera views to render (one row per view, default: ["front"]). Presets: ${VIEW_PRESETS.join(', ')} or { name?, azimuth, elevation }. Cardinal views use level 0° elevation in orthographic mode so ground and height lines are exact.`,
          items: {
            oneOf: [
              { type: 'string', enum: [...VIEW_PRESETS] },
              {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  azimuth: { type: 'number' },
                  elevation: { type: 'number' },
                },
                required: ['azimuth', 'elevation'],
              },
            ],
          },
        },
        width: { type: 'integer', minimum: 128, maximum: 2048, default: 512, description: 'Width of each individual model panel in pixels (default 512).' },
        height: { type: 'integer', minimum: 128, maximum: 2048, default: 768, description: 'Height of each individual model panel in pixels (default 768).' },
        ortho: { type: 'boolean', default: true, description: 'Use a shared-scale orthographic camera (default true).' },
        margin: { type: 'number', minimum: 0.02, maximum: 0.35, default: 0.06, description: 'Fractional margin on each side around the tallest/widest model (default 0.06).' },
        ground_line: { type: 'boolean', default: true, description: 'Draw a shared ground line at Y = 0 across all models (default true).' },
        height_lines: {
          oneOf: [
            { type: 'boolean' },
            { type: 'array', items: { type: 'number', exclusiveMinimum: 0 } },
          ],
          default: false,
          description: 'Draw horizontal measurement height lines and each model\'s exact peak height. Pass true for automatic ticks or an array of heights (e.g. [0.5, 1.0, 1.5, 1.8]).',
        },
        unit: { type: 'string', default: 'm', description: 'Unit label printed next to height measurements (default "m").' },
        outline_overlay: {
          oneOf: [
            { type: 'boolean' },
            {
              type: 'object',
              properties: {
                source: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }], description: 'Source model index (default 0) or label substring.' },
                target: {
                  oneOf: [
                    { type: 'integer', minimum: 0 },
                    { type: 'string' },
                    { type: 'array', items: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] } },
                  ],
                  description: 'Target model index, label substring, array, or "all" (default: model 1 for 2 models, or all others).',
                },
                color: { type: 'string', default: '#38e8ff', description: 'Hex outline color (default "#38e8ff").' },
                width: { type: 'integer', minimum: 1, maximum: 5, default: 2, description: 'Outline stroke width in pixels (1-5, default 2).' },
              },
            },
          ],
          default: false,
          description: 'Draw one model\'s exact orthographic silhouette outline over another model for direct proportion/fit comparison.',
        },
        labels: { type: 'boolean', default: true, description: 'Draw per-model labels, pose subtitles, and view badges (default true).' },
        format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
        wireframe: { type: 'boolean', default: false },
        rig: { type: 'boolean', default: false },
        grid: { type: 'boolean', default: false },
        background: { type: 'string', description: 'Background hex color (default "#1d2027").' },
        output_path: { type: 'string', description: 'Optional output file path for the comparison image.' },
        return_images: { type: 'boolean', default: true, description: 'Include inline MCP image preview (default true).' },
        inline_max_size: { type: 'integer', minimum: 64, maximum: 4096 },
        inline_format: { type: 'string', enum: ['auto', 'png', 'jpeg'], default: 'auto' },
        html: { type: 'boolean', default: false, description: 'Also generate a self-contained HTML viewer for T3 Code html_preview.' },
        html_path: { type: 'string' },
      },
      required: ['models'],
    },
  },
  { ...drawingTool(VIEW_PRESETS, ATTACHMENT_SCHEMA), annotations: ANNOT_LOCAL_WRITE },
  {
    name: 'render_3d_turntable',
    annotations: ANNOT_LOCAL_WRITE,
    description: 'Render a looping 360-degree animated turntable GIF of a local 3D model file and return the saved file path and Markdown tag. A clip plays while the model turns; animation_time holds one moment of it still instead.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file.' },
        output_path: { type: 'string', description: 'Optional output .gif path.' },
        size: { type: 'integer', minimum: 128, maximum: 1024, default: 480 },
        frames: { type: 'integer', minimum: 8, maximum: 72, default: 30 },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Clip name, 0-based index, or "none"/"bind" for the bind pose (default: the first clip).' },
        animation_time: { type: 'number', minimum: 0, description: 'Hold this moment of the clip, in seconds, instead of playing it.' },
        only: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        frame: { type: 'number' },
        view_layer: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'inspect_3d_model',
    annotations: ANNOT_READ_ONLY,
    description:
      'Inspect a local 3D model file (with optional animation pose and attached GLBs) and return its format, file size, bounding box dimensions, mesh/triangle/vertex counts, mesh/group/bone names (for focus/only/hide/attachments), rig/bone count, and animation clips.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file.' },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Optional animation clip name, index, or "none"/"bind" to pose before inspecting.' },
        animation_time: { type: 'number', description: 'Optional animation timestamp in seconds.' },
        attachments: ATTACHMENT_SCHEMA,
        frame: { type: 'number', description: 'Optional Blender .blend timeline frame to evaluate before inspecting.' },
        view_layer: { type: 'string', description: 'Optional Blender .blend view layer name to inspect.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'measure_3d_model',
    annotations: ANNOT_READ_ONLY,
    description:
      'Measure a local 3D model in a chosen pose, with optional GLBs attached to it, and return numbers (model units, metres for glTF; +Y up, the posed model\'s lowest point at y = 0). One call takes a list of measurements: distance between two bones or points, size of a named mesh, girth of a body or limb, and the smallest gap or deepest overlap between two meshes (e.g. an armour plate attached to a bone against the body). Every result carries an "accuracy" sentence saying how exact it is. Takes about 0.1-2 s; no picture is drawn, so pair it with render_3d_model (highlight / focus) to show the place measured.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file (the base model, e.g. the character).' },
        measurements: {
          type: 'array',
          minItems: 1,
          maxItems: 40,
          description: `Measurements to take. Types:\n${MEASUREMENT_HELP}`,
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['distance', 'size', 'girth', 'clearance'] },
              label: { type: 'string', description: 'Optional name echoed back on the result.' },
              from: { description: 'distance: start, as "bone:Name", "mesh:Name" or [x, y, z].' },
              to: { description: 'distance: end, as "bone:Name", "mesh:Name" or [x, y, z].' },
              mesh: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'size / girth: mesh, group or attachment name (substring match). girth defaults to every mesh of the base model.' },
              height: { type: 'number', description: 'girth: height of a level cut above the ground, in model units.' },
              height_frac: { type: 'number', minimum: 0, maximum: 1, description: 'girth: height of a level cut as a fraction of the posed model height (0.5 = halfway up).' },
              around: { description: 'girth on a level cut: pick the outline round this "bone:Name" or [x, y, z] (e.g. an arm instead of the torso). Default: the longest outline.' },
              bone: { type: 'string', description: 'girth: with to_bone, cut square to the line from this bone to to_bone (for limbs in any pose).' },
              to_bone: { type: 'string', description: 'girth: the bone at the far end of the limb segment.' },
              t: { type: 'number', minimum: 0, maximum: 1, default: 0.5, description: 'girth with bone/to_bone: where along the segment to cut (0 = bone, 1 = to_bone).' },
              a: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'clearance: the part to check (mesh or attachment name).' },
              b: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'clearance: what to check it against (default: the whole base model without attachments).' },
              spacing: { type: 'number', exclusiveMinimum: 0, description: 'clearance: sample spacing on a in model units (default: 1/150 of a\'s size). Smaller = tighter tolerance, slower.' },
              max_overlap: { type: 'number', exclusiveMinimum: 0, description: 'clearance: deepest overlap to believe (default: half the smaller mesh\'s size).' },
            },
            required: ['type'],
          },
        },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Optional animation clip name, index, or "none"/"bind" for the bind pose (default: first clip at time 0).' },
        animation_time: { type: 'number', description: 'Optional animation timestamp in seconds.' },
        hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Leave out meshes matching these names before measuring (e.g. a weapon).' },
        attachments: ATTACHMENT_SCHEMA,
        frame: { type: 'number', description: 'Optional Blender .blend timeline frame.' },
        view_layer: { type: 'string', description: 'Optional Blender .blend view layer name.' },
        names: { type: 'boolean', default: false, description: 'Also list every mesh and group name (long for big models). By default only their number is returned.' },
      },
      required: ['path', 'measurements'],
    },
  },
  {
    name: 'rig_3d_model',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'For quick, simple rigs; use Blender for real rigging, weights and animation, and Rubicon to view and measure its export. Give a .glb a skeleton and moving clips, or add, replace, merge into, read and remove clips of one that has them. '
      + 'Joints have a name, a parent and a rest position; a rigid part follows one joint ("bone"), a flexible part (sleeve, hose, neck) bends between several ("bones", with a soft zone "blend" wide). '
      + 'Clips are keyframes in degrees and model units away from the rest pose; 0 to 360 is one full turn. The result is an ordinary skinned .glb: draw a moment with render_3d_model (animation, animation_time) or a loop with render_3d_turntable, and check clearances with measure_3d_model. '
      + 'With only "path" it lists the joints, parts and clips the file has. Takes well under a second; nothing is written unless something changes. Build flexible parts with rings along their length, or they crease.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The .glb to rig or edit.' },
        output_path: { type: 'string', description: 'Where to write the result (.glb). May be the input itself, to change it in place. Needed when anything changes.' },
        up: { type: 'string', enum: ['y', 'z'], default: 'y', description: 'Which axis points up in every position, rotation and move here: "y" as stored in a .glb, or "z" to use the coordinates of the Bob script the model was built from.' },
        joints: {
          type: 'array',
          maxItems: 1024,
          description: 'The skeleton, for a model without one.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Letters, digits, _ and -. Must differ from every part name.' },
              parent: { type: 'string', description: 'Joint it hangs from; leave out for the root.' },
              position: { description: 'Place at rest: [x, y, z] in the file\'s own coordinates, or "part:Name" for the middle of that part.', oneOf: [{ type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }, { type: 'string' }] },
            },
            required: ['name', 'position'],
          },
        },
        bind: {
          type: 'array',
          description: 'Which parts follow which joints. The first entry that fits a part counts, an exact name beats a pattern, and every part must be bound; end with {"parts":"*","bone":"…"} for the rest.',
          items: {
            type: 'object',
            properties: {
              parts: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Part names; * is a wildcard ("plate_*").' },
              bone: { type: 'string', description: 'Rigid: the one joint to follow.' },
              bones: { type: 'array', items: { type: 'string' }, minItems: 2, description: 'Flexible: the joints to bend between, e.g. ["upper_arm","forearm"].' },
              blend: { type: 'number', exclusiveMinimum: 0, description: 'Flexible: width of the soft zone in model units (default: half the shortest gap between the joints).' },
              by: { type: 'string', enum: ['joint', 'distance'], description: 'Flexible: "joint" blends across each joint of a chain (default for a chain); "distance" blends by how near each bone is (hips, shoulders).' },
            },
            required: ['parts'],
          },
        },
        clips: {
          type: 'array',
          description: 'Clips to write. A clip of the same name is replaced, or with mode "merge" only the tracks given are changed.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              ease: { type: 'string', enum: ['linear', 'smooth', 'step'], default: 'linear', description: 'Between keys: even speed, slowing into and out of every key, or holding and jumping.' },
              mode: { type: 'string', enum: ['replace', 'merge'], default: 'replace' },
              tracks: {
                type: 'object',
                description: 'Joint name -> { rotation: [[seconds, x, y, z], …] in degrees round x, then y, then z; move: [[seconds, x, y, z], …]; scale: [[seconds, size] or [seconds, x, y, z], …] }. All count from the rest pose. Example: {"elbow":{"rotation":[[0,0,0,0],[0.5,0,0,60],[1,0,0,0]]}}',
                additionalProperties: {
                  type: 'object',
                  properties: {
                    rotation: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
                    move: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
                    scale: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
                  },
                },
              },
            },
            required: ['name', 'tracks'],
          },
        },
        remove_clips: { type: 'array', items: { type: 'string' }, description: 'Clips to take out, by name.' },
        read_clips: { type: 'array', items: { type: 'string' }, description: 'Return these clips as keyframes in the format of "clips", ready to edit and send back.' },
        replace_rig: { type: 'boolean', default: false, description: 'Drop the skeleton and all clips the file has and build the ones given here.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'fit_3d_plate',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Bend an armour plate so it follows a body at a set distance, and save it as a new .glb. Model the plate flat as a closed solid (studio3d_pipe), place it roughly where it belongs with bone / position / rotation exactly as for an attachment, and this tool curves it over the posed body: one smooth, even bend (never wavy), same thickness, same size, still watertight, cleared from the body by "offset" everywhere. The fitted plate is saved in the plate\'s own space, so the same bone / position / rotation attach it afterwards. Returns numbers, a plain-words "quality" verdict that says when the result is not good enough, and a preview picture with the plate highlighted. Fit in a pose where nothing else is in front of that body part (usually "bind" or an idle pose, with a held weapon in "hide"). Takes about 1-5 s. Limits: UVs and textures of the source plate are not kept; a plate that wraps more than about 60 degrees should be split.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the body model (e.g. the rigged character).' },
        plate: { type: 'string', description: 'Path to the plate model: a closed solid, modelled flat.' },
        output_path: { type: 'string', description: 'Where to write the fitted plate (.glb).' },
        bone: { type: 'string', description: 'Bone the plate is attached to (same meaning as in attachments).' },
        position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Plate offset [x, y, z]: in the bone\'s axes with "bone", else in grounded scene space.' },
        rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Plate rotation [rx, ry, rz] in degrees.' },
        scale: { oneOf: [{ type: 'number', exclusiveMinimum: 0 }, { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }], description: 'Plate scale.' },
        offset: { type: 'number', minimum: 0, default: 0.005, description: 'Distance to keep between the body and the plate\'s inner face, in model units (default 0.005 = 5 mm).' },
        outward: { description: 'Which way is out, from the body through the plate: "auto" (default: the plate\'s thinnest side, away from the body), "+x" / "-x" / "+y" / "-y" / "+z" / "-z" in the plate\'s own axes, or [x, y, z] in scene space.' },
        curve: { type: 'string', enum: ['quadratic', 'plane', 'smooth'], default: 'quadratic', description: '"quadratic": one even bend each way, the smoothest and the default. "plane": tilt only, stays flat. "smooth": a blurred copy of the body, follows it closer but less evenly.' },
        smooth: { type: 'number', minimum: 0.05, maximum: 1, default: 0.3, description: 'For curve "smooth": blur width as a fraction of the plate. Larger is gentler.' },
        keep_size: { type: 'boolean', default: true, description: 'Keep the plate\'s own length along the bend (default). False stretches it over its old footprint.' },
        max_edge: { type: 'number', exclusiveMinimum: 0, description: 'Longest edge in the fitted plate (default 1/24 of its width). Smaller = smoother bend, more triangles.' },
        grid: { type: 'integer', minimum: 8, maximum: 96, default: 40, description: 'Body samples across the plate.' },
        reach: { type: 'number', exclusiveMinimum: 0, description: 'How far in front of and behind the plate to look for the body (default 0.75 x the plate\'s width).' },
        body: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Body meshes to fit to (default: all).' },
        hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Body meshes to leave out, e.g. a held weapon.' },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Pose to fit in: clip name, index, or "none"/"bind" (default: first clip at time 0).' },
        animation_time: { type: 'number', description: 'Timestamp in seconds within the clip.' },
        preview: { type: 'boolean', default: true, description: 'Also render the fitted plate on the body, highlighted, from in front and from the side.' },
        preview_path: { type: 'string', description: 'Where to write the preview picture (default: next to output_path).' },
        return_images: { type: 'boolean', default: true, description: 'Include the preview as an inline image.' },
      },
      required: ['path', 'plate', 'output_path'],
    },
  },

  {
    name: 'wrap_3d_plate',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Make an armour plate that wraps an arm, leg, neck or torso, from nothing but the body model: a shin guard, a bracer, a full sleeve. The plate has hard, flat facets, exactly even thickness, the smallest gap to the body you ask for, and your own outline. Name the limb with "bone" (or give two points) and the way it faces. Saves a watertight .glb, plus its editable Bob script (.pipe) next to it for holes, bevels and materials (build it again with studio3d_pipe). Returns "attachment", ready for the attachments of the other 3D tools, a plain-words "quality" verdict and a preview picture. For a plate modelled by hand that only needs a gentle bend, use fit_3d_plate. '
      + 'Own outline: call once without it, read "size" (the plate\'s own space: "along" counts from the start of the limb\'s centre line, "side" and "out" from its middle; "directions" shows which way each points in the scene), then pass "outline" in those numbers. Takes about 1-5 s, up to 10 s on a large character. Needs a Bob with loft(...).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the body model (e.g. the rigged character).' },
        output_path: { type: 'string', description: 'Where to write the plate (.glb). The Bob script gets the same name with .pipe; one that was changed by hand is never overwritten.' },
        bone: { type: 'string', description: 'The limb\'s bone, e.g. "ThighL". The centre line runs from it to its child bone.' },
        to_bone: { type: 'string', description: 'Bone at the other end of the centre line (default: the furthest child of "bone").' },
        from: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Start of the centre line [x, y, z] in grounded scene space, for a model without bones.' },
        to: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'End of the centre line [x, y, z] in grounded scene space.' },
        start: { type: 'number', default: 0.1, description: 'Where the plate starts, as a fraction of the centre line.' },
        end: { type: 'number', default: 0.9, description: 'Where the plate ends, as a fraction of the centre line.' },
        facing: { description: 'Which way the middle of the plate faces: "front" (default), "back", "left" (the figure\'s own, +X), "right", "up", "down", or [x, y, z] in scene space.', oneOf: [{ type: 'string', enum: ['front', 'back', 'left', 'right', 'up', 'down'] }, { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }] },
        arc: { description: 'Degrees round the limb (default 180; 360 is a closed sleeve), or [from, to] counted from "facing", e.g. [-60, 120]. "arcDirections" in the result shows which way those ends point.', oneOf: [{ type: 'number', exclusiveMinimum: 0, maximum: 360 }, { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }] },
        gap: { type: 'number', minimum: 0, default: 0.005, description: 'Smallest distance between the body and the inside of the plate, in model units (default 0.005 = 5 mm).' },
        thickness: { type: 'number', exclusiveMinimum: 0, default: 0.004, description: 'Thickness of the plate, square to every facet, in model units.' },
        facets: { type: 'integer', minimum: 3, maximum: 48, default: 12, description: 'Facets round the whole limb, the first one in the middle of the plate. 6-8 looks hard-edged, 24 nearly round.' },
        facet_angles: { type: 'array', items: { type: 'number' }, minItems: 1, maxItems: 48, description: 'Own facet directions in degrees from "facing", instead of "facets", e.g. [0, 50, -50, 110, -110, 180].' },
        rows: { type: 'integer', minimum: 1, maximum: 12, default: 2, description: 'Rows of facets along the limb. 1 is a straight taper; more follow a calf or forearm closer.' },
        row_at: { type: 'array', items: { type: 'number' }, maxItems: 11, description: 'Own places for the creases between rows, as fractions of the centre line, instead of "rows".' },
        outline: { type: 'array', description: 'The plate\'s own outline as [[x, y], ...], seen from where it faces: x to the side, y along the limb. Or a list of shapes { view, points, cut }: "facing" [side, along], "side" [out, along], "end" [side, out]; cut: true removes the shape (a notch, a hole), otherwise only what is inside stays. Every shape goes straight through the whole plate.', items: { oneOf: [{ type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, { type: 'object', properties: { view: { type: 'string', enum: ['facing', 'side', 'end'], default: 'facing' }, points: { type: 'array', minItems: 3, items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } }, cut: { type: 'boolean', default: false } }, required: ['points'], additionalProperties: false }] } },
        color: { description: 'Colour as "#rrggbb" or [r, g, b] (default grey).' },
        bones: { type: 'array', items: { type: 'string' }, description: 'Bones whose surface counts as the limb (default: "bone" and the bones along the centre line, such as twist bones).' },
        reach: { type: 'number', exclusiveMinimum: 0, description: 'Leave out what is further than this from the centre line. By default the whole limb counts: the surface its bones move, or without a bone everything that runs round the line and what is worn on it.' },
        body: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Body meshes to wrap (default: all).' },
        hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Body meshes to leave out, e.g. loose clothing or a held weapon.' },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Pose to fit in: clip name, index, or "none"/"bind" (default: first clip at time 0).' },
        animation_time: { type: 'number', description: 'Timestamp in seconds within the clip.' },
        preview: { type: 'boolean', default: true, description: 'Also render the plate on the body, highlighted, from in front, the side and above.' },
        preview_path: { type: 'string', description: 'Where to write the preview picture (default: next to output_path).' },
        return_images: { type: 'boolean', default: true, description: 'Include the preview as an inline image.' },
      },
      required: ['path', 'output_path'],
    },
  },

  // ---------- Rubicon 3D Studio (Blender + Bob Hybrid Modeling & Path-Tracing) ----------
  {
    name: 'studio3d_spec',
    annotations: ANNOT_READ_ONLY,
    description:
      'Return the compact 1-screen Rubicon 3D Studio reference covering primitives, Blender-style modifier stack, material presets, scene operations, Bob-Pipe fast syntax, and available local engines (Bob / Blender).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio3d_create',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Create a new Rubicon 3D Studio scene file (.r3d.json) from empty or a starter preset. Pass preview=true (or "bob"/"three") to also render an inline preview in the same call.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output .r3d.json scene file path.' },
        name: { type: 'string', description: 'Human-readable scene name.' },
        preset: {
          type: 'string',
          enum: [...STUDIO3D_PRESETS],
          description: `Starter preset: ${STUDIO3D_PRESETS.join(', ')} (default: "empty").`,
          default: 'empty',
        },
        preview: { oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['bob', 'three'] }], description: 'Render a quick inline preview in the same call.' },
        include_scene: { type: 'boolean', description: 'Include full scene JSON and compiled pipe in response (default: false for compact output).', default: false },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_inspect',
    annotations: ANNOT_READ_ONLY,
    description:
      'Inspect a Rubicon 3D Studio .r3d.json scene or Bob .pipe script. Evaluates geometry with watertight/non-manifold/volume/bbox checks per named part.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a .r3d.json or .pipe file.' },
        solid: { type: 'boolean', description: 'Require one watertight closed solid per named part.', default: false },
        include_scene: { type: 'boolean', description: 'Include full scene JSON in response (default: false).', default: false },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_edit',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Apply one or more atomic Blender-style scene operations to a .r3d.json file and run solid geometry checks. Pass preview=true (or "bob"/"three") to edit and visually verify in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the .r3d.json scene file.' },
        op: { type: 'object', description: 'Single Studio3DOp object.' },
        ops: { type: 'array', items: { type: 'object' }, description: 'Array of Studio3DOp objects applied atomically.' },
        expected_revision: { type: 'integer', description: 'Optional optimistic-concurrency revision check.' },
        solid: { type: 'boolean', description: 'Verify every named part is a watertight solid.', default: false },
        out_glb: { type: 'string', description: 'Optional path to immediately export the updated scene as GLB.' },
        preview: { oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['bob', 'three'] }], description: 'Render a quick inline preview right after editing.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_pipe',
    annotations: ANNOT_HYBRID_WRITE,
    description:
      'PREFERRED FOR SMALL 3D JOBS: Ultra-fast local Rubicon/Bob modeling & rendering (~3-20ms for solid builds, <2s for quick previews). Evaluates a Bob-Pipe script with --solid watertight checks, exports .glb/.stl/.obj/.blend, and renders PNG/GIF (or pass preview=true to auto-save a temp PNG preview). Supports execution="auto" (uses offload_device or RUBICON_OFFLOAD_DEVICE for heavy renders).',
    inputSchema: {
      type: 'object',
      properties: {
        pipe: { type: 'string', description: 'Inline Bob-Pipe script source. Supports include("rel.pipe") directives.' },
        path: { type: 'string', description: 'Alternative: path to an existing .pipe script file (sets cwd for relative includes/textures).' },
        prepend: { type: 'array', items: { type: 'string' }, description: 'Optional header .pipe file paths prepended before the script (e.g. shared helpers/defs).' },
        vars: { type: 'object', description: 'Optional scalar variable bindings/overrides (e.g. {"radius": 180, "segs": 64}) injected into the script.' },
        solid: { type: 'boolean', description: 'Require one watertight closed shell per named part.', default: true },
        out_glb: { type: 'string', description: 'Optional output .glb path.' },
        out_stl: { type: 'string', description: 'Optional output .stl path.' },
        out_obj: { type: 'string', description: 'Optional output .obj path.' },
        out_blend: { type: 'string', description: 'Optional output editable Blender .blend path (requires Blender).' },
        render_path: { type: 'string', description: 'Optional path-traced render output (.png or .gif).' },
        preview: { type: 'boolean', description: 'When true and render_path is omitted, auto-renders a temp PNG preview and returns an inline image + markdown tag.', default: false },
        width: { type: 'integer', minimum: 128, maximum: 4096, default: 800 },
        height: { type: 'integer', minimum: 128, maximum: 4096, default: 600 },
        spp: { type: 'integer', minimum: 1, maximum: 512, default: 24 },
        frames: { type: 'integer', minimum: 1, maximum: 240 },
        fps: { type: 'integer', minimum: 1, maximum: 60 },
        execution: { type: 'string', enum: ['auto', 'local', 'offload'], default: 'auto', description: '"auto" (default) runs small builds/previews locally and offloads heavy renders when offload_device or RUBICON_OFFLOAD_DEVICE is set.' },
        offload_device: { type: 'string', description: 'Optional Computer Link / Tailscale device name (defaults to RUBICON_OFFLOAD_DEVICE env var).' },
        return_image: { type: 'boolean', description: 'Return inline MCP image preview when render_path or preview=true is used (default: true).', default: true },
        include_pipe: { type: 'boolean', description: 'Echo the input pipe string in the JSON response (default: false to save tokens).', default: false },
      },
    },
  },
  {
    name: 'studio3d_build_parts',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Build many parts in one call. Each part is its own Bob-Pipe script and becomes <out_dir>/<name>.glb. Several are built at once, each in its own process with its own time and memory limit, so one bad part is reported and the others still finish. Parts whose script, shared files and pictures did not change since the last call are skipped (a few ms each). Give "folder" (every .pipe file in it; names starting with "_" are shared helpers) or "parts". The answer lists only parts that need attention in full: failed, not closed, or with a message such as faces that almost touch.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Folder of .pipe files, one per part.' },
        parts: {
          type: 'array',
          maxItems: 1000,
          description: 'Parts given one by one, instead of or besides "folder".',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Part name = file name (letters, digits, "-", "_", ".").' },
              pipe: { type: 'string', description: 'The script itself.' },
              path: { type: 'string', description: 'Or the .pipe file that holds it.' },
              vars: { type: 'object', description: 'Variables for this part only.' },
              solid: { type: 'boolean', description: 'false allows a part that is not closed.' },
              seconds: { type: 'number', exclusiveMinimum: 0, description: 'Time limit for this part.' },
              memory_mb: { type: 'number', minimum: 64, description: 'Memory limit for this part.' },
            },
            required: ['name'],
          },
        },
        out_dir: { type: 'string', description: 'Folder for the .glb files. It also holds parts-build.json, which remembers what was built.' },
        combined: { type: 'string', description: 'Also write all parts together into this .glb (names and materials kept).' },
        prepend: { type: 'array', items: { type: 'string' }, description: 'Shared .pipe files put before every script (looked up in "folder" when not absolute).' },
        vars: { type: 'object', description: 'Variables for every part.' },
        only: { type: 'array', items: { type: 'string' }, description: 'Build only these parts ("arm*" works). The others keep their files; "combined" still holds them and names those that are old.' },
        force: { type: 'boolean', default: false, description: 'Build unchanged parts again too, and write over .glb files this tool did not make.' },
        solid: { type: 'boolean', default: true, description: 'Every part must be a closed solid; one that is not counts as failed.' },
        seconds: { type: 'number', exclusiveMinimum: 0, maximum: 3600, default: 60, description: 'Time limit per part.' },
        memory_mb: { type: 'number', minimum: 64, maximum: 65536, default: 2048, description: 'Memory limit per part.' },
        workers: { type: 'integer', minimum: 1, maximum: 16, description: 'Parts built at once (default: half the processor threads, at most 8, fewer when memory is short).' },
        full: { type: 'boolean', default: false, description: 'List every part with its size, volume and triangles.' },
      },
      required: ['out_dir'],
    },
  },
  {
    name: 'studio3d_render',
    annotations: ANNOT_HYBRID_WRITE,
    description:
      'Render a Rubicon 3D Studio scene (.r3d.json) or .pipe script using either Bob\'s photoreal path tracer (engine: "bob") or Rubicon\'s fast Three.js multi-view studio contact sheet (engine: "three"). Supports execution="auto" offloading for heavy Bob renders when offload_device or RUBICON_OFFLOAD_DEVICE is set. Returns saved file paths, Markdown tag, and inline image previews.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a .r3d.json or .pipe file.' },
        engine: { type: 'string', enum: ['bob', 'three'], default: 'bob', description: '"bob" for photoreal path-tracing (PNG/GIF) or "three" for fast multi-view studio sheet.' },
        output_path: { type: 'string', description: 'Optional output image path (.png or .gif).' },
        width: { type: 'integer', minimum: 128, maximum: 4096, default: 1024 },
        height: { type: 'integer', minimum: 128, maximum: 4096, default: 768 },
        spp: { type: 'integer', minimum: 1, maximum: 512, default: 24, description: 'Samples per pixel for Bob path tracer.' },
        views: { type: 'array', items: { type: 'string' }, description: 'Camera views when engine is "three" (e.g. ["iso","front","right","top"]).' },
        contact_sheet: { type: 'boolean', description: 'Composite views into one contact sheet when engine is "three".', default: true },
        execution: { type: 'string', enum: ['auto', 'local', 'offload'], default: 'auto', description: 'For engine="bob": "auto" runs quick previews locally and offloads heavy renders when offload_device or RUBICON_OFFLOAD_DEVICE is set.' },
        offload_device: { type: 'string', description: 'Optional Computer Link / Tailscale device name (defaults to RUBICON_OFFLOAD_DEVICE env var).' },
        return_images: { type: 'boolean', default: true },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_export',
    annotations: ANNOT_LOCAL_WRITE,
    description: 'Export a .r3d.json scene to .glb, .stl, .obj, .pipe, or editable Blender .blend.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Input .r3d.json scene path.' },
        output_path: { type: 'string', description: 'Output file path (.glb, .stl, .obj, .pipe, or .blend).' },
        solid: { type: 'boolean', description: 'Verify watertight closed solids before exporting.', default: false },
      },
      required: ['path', 'output_path'],
    },
  },

  // ---------- Rubicon Local Photo Studio ----------
  {
    name: 'photo_inspect',
    annotations: ANNOT_READ_ONLY,
    description:
      'Inspect a local photo file and return dimensions, EXIF display orientation/size, format, file size, camera metadata, and aspect ratio.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local image file.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'photo_edit',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'PREFERRED FOR SMALL PHOTO JOBS: Fast local non-destructive photo editing on Rubicon (<500ms, zero external dependencies). Pass compare=true to also generate a side-by-side Before | After preview in the same call.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Source photo file path.' },
        output_path: { type: 'string', description: 'Destination photo path (defaults to a temp file; never overwrites source unless overwrite: true).' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing output_path (default: false).', default: false },
        return_image: { type: 'boolean', description: 'Include bounded inline image preview so you can visually verify the edit (default: true).', default: true },
        preview_max_size: { type: 'integer', minimum: 128, maximum: 2048, default: 1024 },
        compare: { type: 'boolean', description: 'Also generate a side-by-side Before | After comparison image in the same call.', default: false },
        ...PHOTO_RECIPE_PROPERTIES,
      },
      required: ['path'],
    },
  },
  {
    name: 'photo_compare',
    annotations: ANNOT_LOCAL_WRITE,
    description:
      'Create a side-by-side Before | After comparison image of two local photos and return an inline preview. Pass html=true for an interactive drag-slider HTML file ready for T3 Code html_preview.',
    inputSchema: {
      type: 'object',
      properties: {
        before_path: { type: 'string', description: 'Original photo path.' },
        after_path: { type: 'string', description: 'Edited photo path.' },
        output_path: { type: 'string', description: 'Optional output comparison image path.' },
        height: { type: 'integer', minimum: 128, maximum: 2048, default: 720 },
        return_image: { type: 'boolean', default: true },
        html: { type: 'boolean', description: 'Also generate an interactive before/after slider HTML file for T3 Code html_preview.', default: false },
        html_path: { type: 'string', description: 'Optional output path for the generated HTML comparison.' },
      },
      required: ['before_path', 'after_path'],
    },
  },
  {
    name: 'photo_batch',
    annotations: ANNOT_LOCAL_WRITE,
    description: 'Apply a photo edit recipe across multiple local photo files into an output directory.',
    inputSchema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: 'List of local source photo file paths.' },
        output_dir: { type: 'string', description: 'Destination directory for edited copies.' },
        suffix: { type: 'string', default: '-edited', description: 'Filename suffix before extension.' },
        overwrite: { type: 'boolean', default: false },
        ...PHOTO_RECIPE_PROPERTIES,
      },
      required: ['files', 'output_dir'],
    },
  },

  // ---------- Rubicon Video Studio (Embedded OpenCutStudio) ----------
  {
    name: 'studio_video_status',
    annotations: ANNOT_READ_ONLY,
    description: 'Check whether Rubicon\'s embedded Video Studio (OpenCutStudio) is installed, built, and running, returning its local URL and MCP endpoint when running.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_video_start',
    annotations: ANNOT_HYBRID_WRITE,
    description: 'Lazily start Rubicon\'s embedded Video Studio (OpenCutStudio) on 127.0.0.1 and return its web URL, authenticated `/mcp` endpoint, bearer token, and ready-to-use T3 Code MCP server config.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio_video_stop',
    annotations: ANNOT_LOCAL_WRITE,
    description: 'Stop the embedded Video Studio (OpenCutStudio) process started by this MCP server.',
    inputSchema: { type: 'object', properties: {} },
  },

  // ---------- Computer Link & Tailscale Job Offloading ----------
  {
    name: 'compute_route',
    annotations: ANNOT_READ_ONLY,
    description:
      'Classify a 3D, photo, or video workload as a small local Rubicon job vs. a heavy Computer Link / Tailscale offload job, returning the recommended target ("local" or "offload"), tier, reason, and estimated local latency.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['studio3d_build', 'studio3d_render', 'photo_edit', 'photo_batch', 'video_export', 'command'] },
        width: { type: 'integer' },
        height: { type: 'integer' },
        spp: { type: 'integer' },
        frames: { type: 'integer' },
        file_count: { type: 'integer' },
        has_offload_peer: { type: 'boolean', default: false },
        preference: { type: 'string', enum: ['auto', 'local', 'offload'], default: 'auto' },
      },
      required: ['kind'],
    },
  },
  {
    name: 'compute_discover',
    annotations: ANNOT_READ_NET,
    description:
      'Discover peers on the same Tailscale network and check which computers are hosting Computer Link (`cl`) or running Rubicon so you can offload heavy 3D/photo/command jobs. Results are cached for 30s unless refresh=true.',
    inputSchema: {
      type: 'object',
      properties: {
        probe_rubicon: { type: 'boolean', description: 'Probe online Tailscale peers for a running Rubicon server (default: true).', default: true },
        rubicon_port: { type: 'integer', default: 8420, description: 'Port to probe for peer Rubicon instances.' },
        refresh: { type: 'boolean', description: 'Bypass the 30s discovery cache and re-probe peers.', default: false },
      },
    },
  },
  {
    name: 'compute_offload_3d',
    annotations: ANNOT_HYBRID_WRITE,
    description:
      'Offload a heavy 3D Bob-Pipe or .r3d.json build/path-trace render to a Computer Link pool worker (Windows or Unix) through `cl pool`, so it uses that computer\'s shared GPU lock and memory guard and shows in `pool_jobs`. Picture files the script names (texture=, rough_tex=, bump_tex=, hdri=; looked up from the script\'s folder) are sent along, and a missing one is reported before anything is sent. Retrieves outputs locally and returns an inline preview. If the worker can\'t be reached, a small job runs on this computer and a heavy one fails with a clear error.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Target Computer Link / Tailscale device name or IP.' },
        path: { type: 'string', description: 'Local .r3d.json scene or .pipe script path.' },
        pipe: { type: 'string', description: 'Alternative: inline Bob-Pipe script source.' },
        output_path: { type: 'string', description: 'Local output path (.png, .gif, .glb, .stl, or .obj).' },
        width: { type: 'integer', default: 1024 },
        height: { type: 'integer', default: 768 },
        spp: { type: 'integer', default: 32 },
        solid: { type: 'boolean', default: false },
        via: { type: 'string', enum: ['auto', 'tailscale', 'lan'], default: 'auto' },
        ssh_user: { type: 'string', description: 'No longer used; pool jobs run as the Computer Link user.' },
        timeout_seconds: { type: 'integer', description: 'Time limit for the job (default 600). The worker ends the whole process tree when it passes.' },
        return_image: { type: 'boolean', default: true },
      },
      required: ['device'],
    },
  },
  {
    name: 'compute_run',
    annotations: ANNOT_REMOTE_EXEC,
    description:
      'Run a shell command on a Computer Link pool worker through `cl pool` (shared locks, memory guard, visible in `pool_jobs`). The command runs with `sh` on Unix workers and `cmd` on Windows workers, inside a fresh folder holding `input_files`; `expected_outputs` are pulled back from that folder. An unreachable worker is an error unless `local_fallback` is true.',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Target Computer Link / Tailscale device name or IP.' },
        command: { type: 'string', description: 'Shell command to run inside the folder holding the input files. Write it for the worker\'s own shell (cmd on Windows).' },
        timeout_seconds: { type: 'integer', description: 'Time limit for the command (default 600). The worker ends the whole process tree when it passes.' },
        kind: { type: 'string', description: 'Pool workload kind: compute (default), render, bake, unreal, encode, build or test.' },
        local_fallback: { type: 'boolean', default: false, description: 'Run on this computer (through the pool\'s memory guard) when the worker can\'t be reached. Only for light commands.' },
        input_files: { type: 'array', items: { type: 'string' }, description: 'Optional local files to send before running.' },
        expected_outputs: { type: 'array', items: { type: 'string' }, description: 'Optional output filenames in the remote staging dir to pull back.' },
        output_dir: { type: 'string', description: 'Local directory for retrieved output files (defaults to temp dir).' },
        via: { type: 'string', enum: ['auto', 'tailscale', 'lan'], default: 'auto' },
        ssh_user: { type: 'string', description: 'No longer used.' },
      },
      required: ['device', 'command'],
    },
  },
  // ---------- Memory-Aware Async Job Queue (3D, Animation, Photo & Offload) ----------
  {
    name: 'job_submit',
    annotations: ANNOT_HYBRID_WRITE,
    description:
      'Submit a 3D modeling/render/animation, turntable, photo, or remote offload job to Rubicon\'s memory-aware async queue and return immediately with a job_id so the agent can keep working. Automatically paces heavy local jobs against live free RAM + reserve headroom while letting offload or lighter jobs run without head-of-line blocking.',
    inputSchema: JOB_SPEC_SCHEMA,
  },
  {
    name: 'job_submit_batch',
    annotations: ANNOT_HYBRID_WRITE,
    description:
      'Submit multiple 3D, animation, photo, or offload jobs to Rubicon\'s memory-aware queue in a single non-blocking call. Returns immediately with all queued job IDs and live memory/concurrency status.',
    inputSchema: {
      type: 'object',
      properties: {
        jobs: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: JOB_SPEC_SCHEMA,
          description: 'List of jobs to enqueue (up to 32 per call).',
        },
      },
      required: ['jobs'],
    },
  },
  {
    name: 'job_status',
    annotations: ANNOT_READ_ONLY,
    description: 'Check the status, wait reason, timing, and result of a queued/running/finished job by job_id. Returns inline image previews when the job produced images and return_image is true.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job ID returned by job_submit or job_submit_batch.' },
        return_image: { type: 'boolean', default: true, description: 'Include inline MCP image previews from completed render/photo jobs.' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'job_list',
    annotations: ANNOT_READ_ONLY,
    description: 'Inspect Rubicon\'s live memory headroom, queue limits, active/queued job counts, memory-pressure state, and recent jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['queued', 'running', 'done', 'failed', 'cancelled'], description: 'Optional status filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
      },
    },
  },
  {
    name: 'job_wait',
    annotations: ANNOT_READ_ONLY,
    description: 'Wait up to timeout_ms (default 30s, max 120s) for one or more queued jobs to finish (mode: "all" or "any"). Returns cleanly with timedOut=true if still running so agents can poll or keep working.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Single job ID to wait on.' },
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Multiple job IDs to wait on.' },
        mode: { type: 'string', enum: ['all', 'any'], default: 'all', description: 'Wait for "all" listed jobs or "any" single job to settle.' },
        timeout_ms: { type: 'integer', minimum: 50, maximum: 120000, default: 30000 },
        return_images: { type: 'boolean', default: true, description: 'Include inline MCP image previews for newly completed jobs.' },
      },
    },
  },
  {
    name: 'job_cancel',
    annotations: ANNOT_LOCAL_WRITE,
    description: 'Cancel a queued or running job by job_id, cleanly terminating any active local or offload child process.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job ID to cancel.' },
      },
      required: ['job_id'],
    },
  },
] as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing required string argument "${field}".`);
  return value.trim();
}

interface QueuedToolResult {
  summary?: unknown;
  text?: string;
  images?: { data: string; mimeType: string }[];
}

interface McpRuntime {
  videoStudio: () => VideoStudioManager;
  stopVideoStudio: () => Promise<void>;
  discoverCache: Map<string, { at: number; value: Awaited<ReturnType<typeof discoverPeers>> }>;
  jobQueue: JobQueue;
  liveReporter: LiveJobReporter | null;
  heavyTurns?: HeavyTurnOptions;
}

interface LiveProgressSink {
  onStartParts?: (total: number, names: string[]) => void;
  onPart?: (done: number, total: number, part: LiveJobPart) => void;
  setProgress?: (note: string) => void;
  addArtifact?: (filePath: string, customName?: string) => void;
}

const LIVE_TRACKED_MCP_TOOLS = new Set([
  'studio3d_build_parts',
  'studio3d_pipe',
  'studio3d_render',
  'studio3d_create',
  'studio3d_edit',
  'studio3d_export',
  'render_3d_model',
  'render_3d_turntable',
  'compare_3d_models',
  'compare_3d_to_drawing',
  'fit_3d_plate',
  'wrap_3d_plate',
  'rig_3d_model',
  'compute_offload_3d',
  'compute_run',
  'photo_edit',
  'photo_batch',
  'photo_compare',
]);

function makeLiveToolLabel(name: string, args: Record<string, any>): string {
  const base = (p: unknown) => (typeof p === 'string' && p.trim() ? path.basename(p.trim()) : '');
  if (name === 'studio3d_build_parts') {
    const folder = base(args.folder);
    const out = base(args.combined) || base(args.out_dir);
    if (folder) return `Build parts: ${folder}`;
    if (Array.isArray(args.parts)) return `Build ${args.parts.length} part${args.parts.length === 1 ? '' : 's'}${out ? ` → ${out}` : ''}`;
    return 'Build 3D parts';
  }
  if (name === 'studio3d_pipe') {
    const target = base(args.path) || base(args.out_glb) || base(args.out_stl) || base(args.render_path);
    const frames = typeof args.frames === 'number' && args.frames > 1 ? ` (${args.frames}f)` : '';
    return target ? `3D Pipe: ${target}${frames}` : `3D Pipe build${frames}`;
  }
  if (name === 'studio3d_render') return `3D Render: ${base(args.path) || 'scene'}`;
  if (name === 'compute_offload_3d') return `Offload 3D → ${String(args.device || 'peer')}`;
  if (name === 'compute_run') return `Compute Run → ${String(args.device || 'peer')}`;
  if (name === 'photo_batch') return `Photo batch (${Array.isArray(args.files) ? args.files.length : 0} files)`;
  const target = base(args.output_path) || base(args.path) || base(args.before_path);
  return target ? `${name}: ${target}` : name;
}

function collectToolArtifacts(parsed: unknown): LiveJobArtifact[] {
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, any>;
  const seen = new Set<string>();
  const out: LiveJobArtifact[] = [];
  const pushFile = (raw: unknown, customName?: string) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const abs = path.resolve(raw.trim());
    if (seen.has(abs)) return;
    const art = makeFileArtifact(abs, customName);
    if (art) {
      seen.add(abs);
      out.push(art);
    }
  };
  if (Array.isArray(obj.written)) for (const f of obj.written) pushFile(f);
  if (Array.isArray(obj.outputs)) for (const f of obj.outputs) pushFile(f);
  pushFile(obj.renderPath);
  pushFile(obj.previewPath);
  pushFile(obj.preview);
  pushFile(obj.outputPath);
  pushFile(obj.comparePath);
  pushFile(obj.output);
  pushFile(obj.combined?.file);
  pushFile(obj.sheet?.path);
  if (Array.isArray(obj.images)) {
    for (const img of obj.images) pushFile(img?.path);
  }
  if (Array.isArray(obj.parts)) {
    for (const p of obj.parts) pushFile(p?.file, p?.name ? `${p.name}${path.extname(String(p.file || ''))}` : undefined);
  }
  return out;
}

const DISCOVER_CACHE_TTL_MS = 30_000;

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function mdImage(alt: string, filePath: string): string {
  return `![${alt.replace(/[\[\]]/g, '')}](${path.resolve(filePath)})`;
}

function compactEval(res: Awaited<ReturnType<typeof evalBobPipe>>, includePipe = false) {
  const { pipe, ...rest } = res;
  return includePipe ? { ...rest, pipe } : rest;
}

function stripJobImages(job: JobRecord<QueuedToolResult>): JobRecord<unknown> {
  if (!job.result || typeof job.result !== 'object') return job;
  const r = job.result as QueuedToolResult;
  return {
    ...job,
    result: r.summary !== undefined ? r.summary : r.text !== undefined ? { text: r.text } : undefined,
  };
}

/** The answer of fit_3d_plate and wrap_3d_plate: their numbers and a picture of the plate on the body. */
async function platePreview(session: ModelRenderSession, args: Record<string, unknown>, p: {
  file: string;
  output: string;
  plate: ModelAttachment;
  facing: [number, number, number];
  animation?: string | number;
  animationTime?: number;
  hide?: string | string[];
  result: object;
}) {
  const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [];
  let preview: string | undefined;
  if (args.preview !== false) {
    const d = p.facing;
    const az = (Math.atan2(d[0], d[2]) * 180) / Math.PI;
    const el = Math.max(-60, Math.min(60, (Math.asin(Math.max(-1, Math.min(1, d[1]))) * 180) / Math.PI));
    const returnImages = args.return_images !== false;
    const shot = await session.render({
      file: p.file,
      views: [{ name: 'facing', azimuth: az, elevation: el }, { name: 'side', azimuth: az + 80, elevation: el }, { name: 'above', azimuth: az + 25, elevation: Math.min(80, el + 55) }],
      contactSheet: true,
      layout: 'row',
      ortho: true,
      width: 480,
      height: 480,
      animation: p.animation,
      animationTime: p.animationTime,
      hide: p.hide,
      // A name of its own: the body may have parts called "plate" as well.
      attachments: [{ ...p.plate, name: '__new_plate__' }],
      focus: ['__new_plate__'],
      zoom: 0.45,
      highlight: ['__new_plate__'],
      highlightDim: 0.45,
      exposure: 0.6,
      outputPath: typeof args.preview_path === 'string' && args.preview_path.trim()
        ? args.preview_path
        : p.output.replace(/\.glb$/i, '-fit.png'),
      includeData: returnImages,
    });
    preview = shot.sheet?.path ?? shot.images[0]?.path;
    const payload = shot.sheet?.inline ?? (shot.sheet?.base64 ? { base64: shot.sheet.base64, mimeType: shot.sheet.mimeType } : null);
    if (returnImages && payload) content.push({ type: 'image', data: payload.base64, mimeType: payload.mimeType });
  }
  content.unshift({ type: 'text', text: toJson({ ...p.result, ...(preview ? { preview, markdown: mdImage('fitted plate', preview) } : {}) }) });
  return { content };
}

export function createMcpHandler(
  session: ModelRenderSession,
  opts: {
    onCleanup?: (fn: () => Promise<void>) => void;
    queueOptions?: JobQueueOptions;
    liveJobsDir?: string;
    /** Set to let heavy work take turns with every other agent on this computer. */
    heavyTurns?: HeavyTurnOptions;
  } = {},
) {
  const serverInfo = { name: 'rubicon', version: readVersion() };
  let videoMgr: VideoStudioManager | null = null;
  const liveReporter = opts.liveJobsDir ? new LiveJobReporter({ dir: opts.liveJobsDir, source: 'mcp' }) : null;
  const userOnChange = opts.queueOptions?.onChange;
  const jobQueue = new JobQueue({
    ...opts.queueOptions,
    onChange: () => {
      userOnChange?.();
      liveReporter?.syncQueue(jobQueue.list({ limit: 40 }));
    },
  });
  const runtime: McpRuntime = {
    videoStudio: () => {
      if (!videoMgr) {
        const dir = process.env.RUBICON_VIDEO_STUDIO_DIR?.trim() || path.join(os.tmpdir(), 'rubicon-mcp-video-studio');
        videoMgr = new VideoStudioManager(dir, () => '', () => '');
      }
      return videoMgr;
    },
    stopVideoStudio: async () => {
      if (videoMgr) await videoMgr.stop();
    },
    discoverCache: new Map(),
    jobQueue,
    liveReporter,
    heavyTurns: opts.heavyTurns,
  };
  opts.onCleanup?.(async () => {
    jobQueue.close();
    liveReporter?.close();
    await runtime.stopVideoStudio();
  });

  return async function handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const hasId = msg.id !== undefined && msg.id !== null;
    const id = msg.id ?? null;
    const method = msg.method;

    // Notifications (no id) require no response.
    if (!hasId) return null;

    try {
      if (method === 'initialize') {
        const clientVersion = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo,
            instructions: MCP_INSTRUCTIONS,
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      }
      if (method === 'tools/call') {
        const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const args = (msg.params?.arguments && typeof msg.params.arguments === 'object') ? msg.params.arguments : {};
        if (runtime.liveReporter && LIVE_TRACKED_MCP_TOOLS.has(name)) {
          const defaultOffloadDevice = process.env.RUBICON_OFFLOAD_DEVICE?.trim() || undefined;
          const profile = estimateWorkloadProfile(name, args, defaultOffloadDevice);
          const started = runtime.liveReporter.startJob({
            kind: name,
            label: makeLiveToolLabel(name, args),
            lane: profile.lane,
            device: profile.device,
            estimatedMemMb: profile.estimatedMemMb,
          });
          const sink: LiveProgressSink = {
            onStartParts: (total) => {
              runtime.liveReporter?.updateJob(started.id, {
                progressDone: 0,
                progressTotal: total,
                progress: `Building 0/${total} parts`,
              });
            },
            onPart: (done, total, part) => {
              runtime.liveReporter?.addPart(started.id, part, done, total);
            },
            setProgress: (note) => {
              runtime.liveReporter?.updateJob(started.id, { progress: note });
            },
            addArtifact: (filePath, customName) => {
              runtime.liveReporter?.addArtifact(started.id, filePath, customName);
            },
          };
          const t0 = performance.now();
          const result = await callToolInTurn(session, runtime, name, args, undefined, sink);
          const elapsedMs = performance.now() - t0;
          const textBlock = (result.content ?? []).find((c): c is { type: 'text'; text: string } => c.type === 'text');
          let parsed: unknown;
          try { parsed = textBlock?.text ? JSON.parse(textBlock.text) : undefined; } catch {}
          const artifacts = collectToolArtifacts(parsed);
          runtime.liveReporter.finishJob(
            started.id,
            result.isError ? 'failed' : 'done',
            {
              elapsedMs,
              ...(result.isError ? { error: textBlock?.text?.slice(0, 600) || `${name} failed.` } : {}),
              artifacts,
            },
          );
          return { jsonrpc: '2.0', id, result };
        }
        const result = await callToolInTurn(session, runtime, name, args);
        return { jsonrpc: '2.0', id, result };
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      };
    }
  };
}

function asNameFilter(value: unknown): string | string[] | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    const items = value.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map((v) => v.trim());
    return items.length ? items : undefined;
  }
  return undefined;
}

function asNumberPair(value: unknown, field: string): [number, number] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length !== 2 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error(`Invalid "${field}": expected a 2-number array [min, max].`);
  }
  return [value[0], value[1]];
}

/** A number, or undefined when left out. Anything else is an error, so a mistyped option is never skipped silently. */
function asNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`"${field}" must be a number, not ${JSON.stringify(value)}.`);
  return value;
}

function asNumberTriple(value: unknown, field: string): [number, number, number] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length !== 3 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error(`Invalid "${field}": expected a 3-number array [x, y, z].`);
  }
  return [value[0], value[1], value[2]];
}

function asMapView(value: unknown): MapView | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (!MAP_VIEWS.includes(value as MapView)) throw new Error(`Invalid "map_view": use one of ${MAP_VIEWS.join(', ')}.`);
  return value as MapView;
}

function asAttachments(value: unknown, field = 'attachments'): ModelAttachment[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`Invalid "${field}": expected an array of attachment objects.`);
  if (!value.length) return undefined;
  return value.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw new Error(`Invalid ${field}[${i}]: expected an object with "path".`);
    const scaleRaw = (raw as any).scale;
    let scale: number | [number, number, number] | undefined;
    if (typeof scaleRaw === 'number' && Number.isFinite(scaleRaw) && scaleRaw > 0) scale = scaleRaw;
    else if (scaleRaw !== undefined && scaleRaw !== null) scale = asNumberTriple(scaleRaw, `${field}[${i}].scale`);
    return {
      file: asString((raw as any).path, `${field}[${i}].path`),
      name: typeof (raw as any).name === 'string' && (raw as any).name.trim() ? (raw as any).name.trim() : undefined,
      bone: typeof (raw as any).bone === 'string' && (raw as any).bone.trim() ? (raw as any).bone.trim() : undefined,
      position: asNumberTriple((raw as any).position, `${field}[${i}].position`),
      rotation: asNumberTriple((raw as any).rotation, `${field}[${i}].rotation`),
      scale,
      color: typeof (raw as any).color === 'string' && (raw as any).color.trim() ? (raw as any).color.trim() : undefined,
      frame: typeof (raw as any).frame === 'number' ? (raw as any).frame : undefined,
      viewLayer: typeof (raw as any).view_layer === 'string' && (raw as any).view_layer.trim() ? (raw as any).view_layer.trim() : undefined,
    };
  });
}

/** A picture's answer without name lists longer than 30; the counts stay, and inspect_3d_model gives the lists. */
function shortMeta(meta: ModelGeometryMeta | null) {
  if (!meta) return meta;
  const long = (['meshNames', 'groupNames', 'boneNames'] as const).filter((k) => (meta[k]?.length ?? 0) > 30);
  if (!long.length) return meta;
  const short: Record<string, unknown> = { ...meta };
  for (const k of long) delete short[k];
  return { ...short, namesLeftOut: Object.fromEntries(long.map((k) => [k, meta[k]!.length])), hint: 'names: true or inspect_3d_model lists them.' };
}

function summarizeImage(img: {
  view?: string;
  path: string;
  width: number;
  height: number;
  bytes: number;
  mimeType: string;
  inline?: { width: number; height: number; bytes: number; mimeType: string };
}) {
  return {
    ...(img.view !== undefined ? { view: img.view } : {}),
    path: img.path,
    width: img.width,
    height: img.height,
    bytes: img.bytes,
    mimeType: img.mimeType,
    ...(img.inline
      ? { inline: { width: img.inline.width, height: img.inline.height, bytes: img.inline.bytes, mimeType: img.inline.mimeType } }
      : {}),
  };
}

function extractPhotoRecipe(args: Record<string, any>): PhotoEditRecipe {
  const recipe: PhotoEditRecipe = {};
  if (args.crop && typeof args.crop === 'object') recipe.crop = args.crop;
  if (typeof args.rotate === 'number') recipe.rotate = args.rotate;
  if (args.flip_x !== undefined) recipe.flipX = Boolean(args.flip_x);
  if (args.flip_y !== undefined) recipe.flipY = Boolean(args.flip_y);
  if (args.resize && typeof args.resize === 'object') recipe.resize = args.resize;
  if (typeof args.exposure === 'number') recipe.exposure = args.exposure;
  if (typeof args.brightness === 'number') recipe.brightness = args.brightness;
  if (typeof args.contrast === 'number') recipe.contrast = args.contrast;
  if (typeof args.saturation === 'number') recipe.saturation = args.saturation;
  if (typeof args.gamma === 'number') recipe.gamma = args.gamma;
  if (typeof args.temperature === 'number') recipe.temperature = args.temperature;
  if (typeof args.tint === 'number') recipe.tint = args.tint;
  if (typeof args.highlights === 'number') recipe.highlights = args.highlights;
  if (typeof args.shadows === 'number') recipe.shadows = args.shadows;
  if (typeof args.hue === 'number') recipe.hue = args.hue;
  if (args.auto_levels !== undefined) recipe.autoLevels = Boolean(args.auto_levels);
  if (typeof args.sharpen === 'number') recipe.sharpen = args.sharpen;
  if (typeof args.blur === 'number') recipe.blur = args.blur;
  if (typeof args.denoise === 'number') recipe.denoise = args.denoise;
  if (typeof args.vignette === 'number') recipe.vignette = args.vignette;
  if (typeof args.preset === 'string' && PHOTO_PRESETS.includes(args.preset as PhotoPreset)) {
    recipe.preset = args.preset as PhotoPreset;
  }
  if (args.border && typeof args.border === 'object') recipe.border = args.border;
  if (args.text && typeof args.text === 'object') recipe.text = args.text;
  if (typeof args.format === 'string' && ['png', 'jpeg', 'webp', 'avif'].includes(args.format)) {
    recipe.format = args.format as PhotoOutputFormat;
  }
  if (typeof args.quality === 'number') recipe.quality = args.quality;
  return recipe;
}

async function inlineImageFromFile(filePath: string): Promise<{ type: 'image'; data: string; mimeType: string } | null> {
  if (!fs.existsSync(filePath)) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.png' && ext !== '.jpg' && ext !== '.jpeg') return null;
  const buf = fs.readFileSync(filePath);
  if (buf.length <= 2 * 1024 * 1024) {
    return {
      type: 'image',
      data: buf.toString('base64'),
      mimeType: ext === '.png' ? 'image/png' : 'image/jpeg',
    };
  }
  try {
    const preview = await createPhotoPreview(filePath, 1280);
    return { type: 'image', data: preview.base64, mimeType: preview.mimeType };
  } catch {
    return null;
  }
}

async function renderScenePreview(
  session: ModelRenderSession,
  scene: Studio3DScene,
  mode: true | 'bob' | 'three',
): Promise<{ path: string; engine: 'bob' | 'three'; inline: { type: 'image'; data: string; mimeType: string } | null } | null> {
  const engine: 'bob' | 'three' = mode === 'three' ? 'three' : (mode === 'bob' || findBobBinary() ? 'bob' : 'three');
  if (engine === 'bob') {
    const outPath = path.join(os.tmpdir(), `rubicon-preview-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    const { pipe } = compileSceneToPipe(scene);
    const res = await evalBobPipe({ pipe, renderPath: outPath, size: [640, 480], spp: 16 });
    if (!res.ok || !fs.existsSync(outPath)) return null;
    return { path: outPath, engine: 'bob', inline: await inlineImageFromFile(outPath) };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-prev-'));
  try {
    const glb = path.join(tmpDir, 'scene.glb');
    const built = await buildStudio3DScene(scene, { outGlb: glb });
    if (!built.ok) return null;
    const outPath = path.join(os.tmpdir(), `rubicon-preview-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    const rendered = await session.render({
      file: glb,
      views: ['iso'],
      width: 640,
      height: 480,
      outputPath: outPath,
      includeData: true,
      inlineFormat: 'auto',
    });
    const primary = rendered.images[0];
    const payload = primary?.inline ?? (primary?.base64 ? { base64: primary.base64, mimeType: primary.mimeType } : null);
    return {
      path: primary?.path ?? outPath,
      engine: 'three',
      inline: payload ? { type: 'image', data: payload.base64, mimeType: payload.mimeType } : null,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Runs a tool, after waiting for a turn when it is heavy work on this computer (src/heavy-turn.ts). */
async function callToolInTurn(
  session: ModelRenderSession,
  runtime: McpRuntime,
  name: string,
  args: Record<string, any>,
  signal?: AbortSignal,
  sink?: LiveProgressSink,
  queued = false,
): Promise<{ isError?: boolean; content: ({ type: string; text?: string; data?: string; mimeType?: string })[] }> {
  let done = () => {};
  if (runtime.heavyTurns && QUEUEABLE_TOOL_SET.has(name)) {
    try {
      done = await heavyTurn(name, args, {
        ...runtime.heavyTurns, signal, memoryChecked: queued, onWait: (reason) => sink?.setProgress?.(reason),
      });
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
    }
  }
  try {
    return await callTool(session, runtime, name, args, signal, sink);
  } finally {
    done();
  }
}

async function callTool(
  session: ModelRenderSession,
  runtime: McpRuntime,
  name: string,
  args: Record<string, any>,
  signal?: AbortSignal,
  sink?: LiveProgressSink,
) {
  try {
    // ---------- Existing Three.js model render/inspect tools ----------
    if (name === 'render_3d_model') {
      const file = asString(args.path, 'path');
      const returnImages = args.return_images !== false;
      const contactSheet = Boolean(args.contact_sheet);
      const views = Array.isArray(args.views) && args.views.length ? (args.views as ViewSpec[]) : ['iso'];
      const inlineFormat = args.inline_format === 'png' || args.inline_format === 'jpeg' ? args.inline_format : 'auto';
      const out = await session.render({
        file,
        views,
        contactSheet,
        layout: args.layout === 'row' ? 'row' : args.layout === 'grid' ? 'grid' : undefined,
        columns: typeof args.columns === 'number' && Number.isInteger(args.columns) ? args.columns : undefined,
        labels: args.labels === undefined ? undefined : Boolean(args.labels),
        width: typeof args.width === 'number' ? args.width : undefined,
        height: typeof args.height === 'number' ? args.height : undefined,
        format: args.format === 'jpeg' ? 'jpeg' : 'png',
        wireframe: Boolean(args.wireframe),
        rig: Boolean(args.rig),
        grid: Boolean(args.grid),
        background: typeof args.background === 'string' ? args.background : undefined,
        animation: (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined,
        animationTime: typeof args.animation_time === 'number' ? args.animation_time : undefined,
        focus: asNameFilter(args.focus),
        yRange: asNumberPair(args.y_range, 'y_range'),
        target: asNumberTriple(args.target, 'target'),
        zoom: typeof args.zoom === 'number' ? args.zoom : undefined,
        only: asNameFilter(args.only),
        hide: asNameFilter(args.hide),
        highlight: asNameFilter(args.highlight),
        highlightDim: typeof args.highlight_dim === 'number' ? args.highlight_dim : undefined,
        highlightColor: typeof args.highlight_color === 'string' && args.highlight_color.trim() ? args.highlight_color.trim() : undefined,
        mapView: asMapView(args.map_view),
        backfaces: typeof args.backfaces === 'string' && args.backfaces.trim() ? args.backfaces.trim() : args.backfaces === true,
        ortho: Boolean(args.ortho),
        margin: typeof args.margin === 'number' ? args.margin : undefined,
        exposure: typeof args.exposure === 'number' ? args.exposure : undefined,
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
        attachments: asAttachments(args.attachments),
        outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
        outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
        includeData: returnImages,
        ...(returnImages ? {
          inlineFormat,
          inlineMaxSize: typeof args.inline_max_size === 'number' ? args.inline_max_size : undefined,
        } : {}),
      });

      const primaryPath = out.sheet?.path ?? out.images[0]?.path;
      const htmlPath = (args.html || typeof args.html_path === 'string')
        ? writeModelGalleryHtml({
            modelFile: out.file,
            images: out.sheet ? [{ view: 'contact_sheet', path: out.sheet.path, width: out.sheet.width, height: out.sheet.height }] : out.images,
            meta: out.meta,
            htmlPath: typeof args.html_path === 'string' && args.html_path.trim() ? args.html_path : undefined,
          })
        : undefined;
      const summary = {
        file: out.file,
        format: out.format,
        ...(out.sheet ? { sheet: summarizeImage({ ...out.sheet, view: undefined }) } : {}),
        images: out.images.map((img) => summarizeImage(img)),
        ...(primaryPath ? { markdown: mdImage(path.basename(out.file), primaryPath) } : {}),
        ...(htmlPath ? { htmlPath } : {}),
        ...(out.mapView ? { mapView: out.mapView } : {}),
        ...(out.backfacePercent ? { backfacePercent: out.backfacePercent } : {}),
        meta: args.names === true ? out.meta : shortMeta(out.meta),
      };
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: toJson(summary) },
      ];
      if (returnImages) {
        if (out.sheet) {
          const payload = out.sheet.inline ?? (out.sheet.base64 ? { base64: out.sheet.base64, mimeType: out.sheet.mimeType } : null);
          if (payload) content.push({ type: 'image', data: payload.base64, mimeType: payload.mimeType });
        } else {
          for (const img of out.images) {
            const payload = img.inline ?? (img.base64 ? { base64: img.base64, mimeType: img.mimeType } : null);
            if (payload) content.push({ type: 'image', data: payload.base64, mimeType: payload.mimeType });
          }
        }
      }
      return { content };
    }

    if (name === 'compare_3d_models') {
      if (!Array.isArray(args.models) || args.models.length < 2) {
        throw new Error('Provide "models" with at least 2 entries ({ path, label?, animation?, animation_time?, ... }).');
      }
      const models: CompareModelEntry[] = args.models.map((raw: any, i: number) => {
        if (!raw || typeof raw !== 'object') throw new Error(`Invalid models[${i}]: expected an object with "path".`);
        return {
          file: asString(raw.path, `models[${i}].path`),
          label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined,
          animation: (typeof raw.animation === 'string' || typeof raw.animation === 'number') ? raw.animation : undefined,
          animationTime: typeof raw.animation_time === 'number' ? raw.animation_time : undefined,
          only: asNameFilter(raw.only),
          hide: asNameFilter(raw.hide),
          highlight: asNameFilter(raw.highlight),
          highlightDim: typeof raw.highlight_dim === 'number' ? raw.highlight_dim : undefined,
          exposure: typeof raw.exposure === 'number' ? raw.exposure : undefined,
          scale: typeof raw.scale === 'number' ? raw.scale : undefined,
          frame: typeof raw.frame === 'number' ? raw.frame : undefined,
          viewLayer: typeof raw.view_layer === 'string' && raw.view_layer.trim() ? raw.view_layer.trim() : undefined,
          attachments: asAttachments(raw.attachments, `models[${i}].attachments`),
        };
      });
      const returnImages = args.return_images !== false && args.return_image !== false;
      const views = Array.isArray(args.views) && args.views.length ? (args.views as ViewSpec[]) : ['front'];
      const inlineFormat = args.inline_format === 'png' || args.inline_format === 'jpeg' ? args.inline_format : 'auto';
      const heightLines: boolean | number[] = Array.isArray(args.height_lines)
        ? args.height_lines.filter((n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
        : Boolean(args.height_lines);
      const outlineOverlay: boolean | OutlineOverlaySpec = args.outline_overlay && typeof args.outline_overlay === 'object'
        ? args.outline_overlay as OutlineOverlaySpec
        : Boolean(args.outline_overlay);
      const out = await session.compare({
        models,
        views,
        width: typeof args.width === 'number' ? args.width : undefined,
        height: typeof args.height === 'number' ? args.height : undefined,
        ortho: args.ortho === undefined ? true : Boolean(args.ortho),
        margin: typeof args.margin === 'number' ? args.margin : undefined,
        groundLine: args.ground_line === undefined ? true : Boolean(args.ground_line),
        heightLines,
        unit: typeof args.unit === 'string' ? args.unit : undefined,
        outlineOverlay,
        labels: args.labels === undefined ? true : Boolean(args.labels),
        format: args.format === 'jpeg' ? 'jpeg' : 'png',
        wireframe: Boolean(args.wireframe),
        rig: Boolean(args.rig),
        grid: Boolean(args.grid),
        background: typeof args.background === 'string' ? args.background : undefined,
        outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
        includeData: returnImages,
        ...(returnImages ? {
          inlineFormat,
          inlineMaxSize: typeof args.inline_max_size === 'number' ? args.inline_max_size : undefined,
        } : {}),
      });
      const htmlPath = (args.html || typeof args.html_path === 'string')
        ? writeModelGalleryHtml({
            modelFile: out.models.map((m) => m.label).join(' vs '),
            images: [{ view: 'compare', path: out.image.path, width: out.image.width, height: out.image.height }],
            meta: null,
            htmlPath: typeof args.html_path === 'string' && args.html_path.trim() ? args.html_path : undefined,
          })
        : undefined;
      const summary = {
        image: summarizeImage(out.image),
        views: out.views,
        models: out.models,
        sharedScale: out.sharedScale,
        ...(out.heightLines ? { heightLines: out.heightLines } : {}),
        ...(out.outlineOverlay ? { outlineOverlay: out.outlineOverlay } : {}),
        markdown: mdImage(out.models.map((m) => m.label).join(' vs '), out.image.path),
        ...(htmlPath ? { htmlPath } : {}),
      };
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: toJson(summary) },
      ];
      if (returnImages) {
        const payload = out.image.inline ?? (out.image.base64 ? { base64: out.image.base64, mimeType: out.image.mimeType } : null);
        if (payload) content.push({ type: 'image', data: payload.base64, mimeType: payload.mimeType });
      }
      return { content };
    }

    if (name === 'compare_3d_to_drawing') {
      const { image, ...out } = await session.compareDrawing({
        ...drawingOptions(args, asAttachments(args.attachments)),
        includeData: args.return_images !== false,
      });
      const shown = image.inline ?? (image.base64 ? { base64: image.base64, mimeType: image.mimeType } : null);
      return {
        content: [
          { type: 'text' as const, text: toJson({ image: summarizeImage(image), ...out, markdown: mdImage(`${path.basename(out.model.file)} and the drawing`, image.path) }) },
          ...(shown ? [{ type: 'image' as const, data: shown.base64, mimeType: shown.mimeType }] : []),
        ],
      };
    }

    if (name === 'render_3d_turntable') {
      const file = asString(args.path, 'path');
      const out = await session.turntable({
        file,
        outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
        size: typeof args.size === 'number' ? args.size : undefined,
        frames: typeof args.frames === 'number' ? args.frames : undefined,
        animation: (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined,
        animationTime: typeof args.animation_time === 'number' ? args.animation_time : undefined,
        only: asNameFilter(args.only),
        hide: asNameFilter(args.hide),
        highlight: asNameFilter(args.highlight),
        highlightDim: typeof args.highlight_dim === 'number' ? args.highlight_dim : undefined,
        highlightColor: typeof args.highlight_color === 'string' && args.highlight_color.trim() ? args.highlight_color.trim() : undefined,
        ortho: Boolean(args.ortho),
        margin: typeof args.margin === 'number' ? args.margin : undefined,
        exposure: typeof args.exposure === 'number' ? args.exposure : undefined,
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
      });
      return { content: [{ type: 'text', text: toJson({ ...out, markdown: mdImage(`${path.basename(file)} turntable`, out.output) }) }] };
    }

    if (name === 'inspect_3d_model') {
      const file = asString(args.path, 'path');
      const out = await session.inspect(file, {
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
        animation: (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined,
        animationTime: typeof args.animation_time === 'number' ? args.animation_time : undefined,
        attachments: asAttachments(args.attachments),
      });
      return { content: [{ type: 'text', text: toJson(out) }] };
    }

    if (name === 'measure_3d_model') {
      const file = asString(args.path, 'path');
      if (!Array.isArray(args.measurements) || !args.measurements.length) {
        throw new Error('measurements must be a non-empty array, e.g. [{"type":"size","mesh":"body"}].');
      }
      const out = await session.measure({
        file,
        measurements: args.measurements as ModelMeasurement[],
        animation: (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined,
        animationTime: typeof args.animation_time === 'number' ? args.animation_time : undefined,
        hide: (typeof args.hide === 'string' || Array.isArray(args.hide)) ? args.hide as string | string[] : undefined,
        names: args.names === true,
        attachments: asAttachments(args.attachments),
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
      });
      const hint = args.names === true ? {} : { hint: 'names: true lists the mesh names, inspect_3d_model also the bones and clips.' };
      return { content: [{ type: 'text', text: toJson({ ...out, ...hint }) }] };
    }

    if (name === 'rig_3d_model') {
      const { path: _file, output_path: _out, ...spec } = args;
      const out = await rigGlbFile(
        asString(args.path, 'path'),
        spec as RigSpec,
        typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path : undefined,
      );
      return { content: [{ type: 'text', text: toJson(out) }] };
    }

    if (name === 'fit_3d_plate') {
      const file = asString(args.path, 'path');
      const scaleRaw = args.scale;
      const plate: ModelAttachment = {
        file: asString(args.plate, 'plate'),
        name: 'plate',
        bone: typeof args.bone === 'string' && args.bone.trim() ? args.bone.trim() : undefined,
        position: asNumberTriple(args.position, 'position'),
        rotation: asNumberTriple(args.rotation, 'rotation'),
        scale: typeof scaleRaw === 'number' && scaleRaw > 0 ? scaleRaw : asNumberTriple(scaleRaw, 'scale'),
      };
      const hide = (typeof args.hide === 'string' || Array.isArray(args.hide)) ? args.hide as string | string[] : undefined;
      const animation = (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined;
      const animationTime = typeof args.animation_time === 'number' ? args.animation_time : undefined;
      const out = await session.fitPlate({
        file,
        plate,
        outputPath: asString(args.output_path, 'output_path'),
        offset: typeof args.offset === 'number' ? args.offset : undefined,
        outward: typeof args.outward === 'string' ? args.outward : asNumberTriple(args.outward, 'outward'),
        curve: args.curve === 'plane' || args.curve === 'smooth' || args.curve === 'quadratic' ? args.curve : undefined,
        smooth: typeof args.smooth === 'number' ? args.smooth : undefined,
        grid: typeof args.grid === 'number' ? args.grid : undefined,
        maxEdge: typeof args.max_edge === 'number' ? args.max_edge : undefined,
        keepSize: typeof args.keep_size === 'boolean' ? args.keep_size : undefined,
        reach: typeof args.reach === 'number' ? args.reach : undefined,
        body: (typeof args.body === 'string' || Array.isArray(args.body)) ? args.body as string | string[] : undefined,
        hide,
        animation,
        animationTime,
      });
      const attach = { path: out.output, name: 'plate', ...(plate.bone ? { bone: plate.bone } : {}), ...(plate.position ? { position: plate.position } : {}), ...(plate.rotation ? { rotation: plate.rotation } : {}), ...(plate.scale ? { scale: plate.scale } : {}) };
      return platePreview(session, args, { file, animation, animationTime, hide, facing: out.outward.direction, plate: { ...plate, file: out.output }, output: out.output, result: { ...out, attachment: attach } });
    }

    if (name === 'wrap_3d_plate') {
      const file = asString(args.path, 'path');
      const names = (v: unknown) => (typeof v === 'string' || Array.isArray(v)) ? v as string | string[] : undefined;
      const numbers = (v: unknown, field: string) => {
        if (v === undefined || v === null) return undefined;
        if (!Array.isArray(v) || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) throw new Error(`${field} must be a list of numbers.`);
        return v as number[];
      };
      const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
      const hide = names(args.hide);
      const animation = (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined;
      const animationTime = asNumber(args.animation_time, 'animation_time');
      const { attachment, ...out } = await session.wrapPlate({
        file,
        outputPath: asString(args.output_path, 'output_path'),
        bone: text(args.bone),
        toBone: text(args.to_bone),
        from: asNumberTriple(args.from, 'from'),
        to: asNumberTriple(args.to, 'to'),
        start: asNumber(args.start, 'start'),
        end: asNumber(args.end, 'end'),
        facing: typeof args.facing === 'string' ? args.facing : asNumberTriple(args.facing, 'facing'),
        arc: Array.isArray(args.arc) ? numbers(args.arc, 'arc') as [number, number] : asNumber(args.arc, 'arc'),
        gap: asNumber(args.gap, 'gap'),
        thickness: asNumber(args.thickness, 'thickness'),
        facets: asNumber(args.facets, 'facets'),
        facetAngles: numbers(args.facet_angles, 'facet_angles'),
        rows: asNumber(args.rows, 'rows'),
        rowAt: numbers(args.row_at, 'row_at'),
        outline: args.outline,
        color: typeof args.color === 'string' ? args.color : asNumberTriple(args.color, 'color'),
        bones: Array.isArray(args.bones) ? args.bones.map(String) : undefined,
        reach: asNumber(args.reach, 'reach'),
        body: names(args.body),
        hide,
        animation,
        animationTime,
      });
      const { file: glb, ...place } = attachment;
      return platePreview(session, args, { file, animation, animationTime, hide, facing: out.facing, plate: attachment, output: out.output, result: { ...out, attachment: { path: glb, ...place } } });
    }

    // ---------- Rubicon 3D Studio tools ----------
    if (name === 'studio3d_spec') {
      const info = {
        engines: { bob: Boolean(findBobBinary()), blender: Boolean(findBlenderBinary()) },
        presets: STUDIO3D_PRESETS,
        spec: studio3dSpec(),
      };
      return { content: [{ type: 'text', text: `${info.spec}\n\nEngines: bob=${info.engines.bob}, blender=${info.engines.blender}` }] };
    }

    if (name === 'studio3d_create') {
      const file = path.resolve(asString(args.path, 'path'));
      const preset = typeof args.preset === 'string' && STUDIO3D_PRESETS.includes(args.preset as Studio3DPresetName)
        ? (args.preset as Studio3DPresetName)
        : 'empty';
      const sceneName = typeof args.name === 'string' && args.name.trim()
        ? args.name.trim()
        : path.basename(file, path.extname(file)).replace(/\.r3d$/i, '');
      const scene = createPresetScene(preset, sceneName);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(scene, null, 2) + '\n', 'utf8');
      const previewMode = args.preview === 'bob' || args.preview === 'three' ? args.preview : args.preview ? true : null;
      const preview = previewMode ? await renderScenePreview(session, scene, previewMode) : null;
      const includeScene = Boolean(args.include_scene);
      const summary = {
        ok: true,
        path: file,
        id: scene.id,
        name: scene.name,
        preset,
        revision: scene.revision,
        objectCount: scene.objects.length,
        ...(preview ? { previewPath: preview.path, previewEngine: preview.engine, markdown: mdImage(scene.name, preview.path) } : {}),
        ...(includeScene ? { scene, pipe: compileSceneToPipe(scene).pipe } : {}),
      };
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: toJson(summary) },
      ];
      if (preview?.inline) content.push(preview.inline);
      return { content };
    }

    if (name === 'studio3d_inspect') {
      const file = path.resolve(asString(args.path, 'path'));
      if (file.endsWith('.pipe')) {
        const pipe = fs.readFileSync(file, 'utf8');
        const res = await evalBobPipe({ pipe, cwd: path.dirname(file), solid: Boolean(args.solid) });
        return { isError: !res.ok, content: [{ type: 'text', text: toJson(compactEval(res)) }] };
      }
      const scene = JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene;
      const res = await buildStudio3DScene(scene, { solid: Boolean(args.solid) });
      return {
        isError: !res.ok,
        content: [{
          type: 'text',
          text: toJson({
            ok: res.ok,
            name: scene.name,
            revision: scene.revision,
            objectCount: scene.objects.length,
            eval: compactEval(res),
            ...(args.include_scene ? { scene } : {}),
          }),
        }],
      };
    }

    if (name === 'studio3d_edit') {
      const file = path.resolve(asString(args.path, 'path'));
      let scene = JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene;
      if (typeof args.expected_revision === 'number' && scene.revision !== args.expected_revision) {
        throw new Error(`Revision conflict: expected ${args.expected_revision}, current is ${scene.revision}.`);
      }
      const ops: Studio3DOp[] = Array.isArray(args.ops) ? args.ops : args.op ? [args.op] : [];
      if (!ops.length) throw new Error('Provide "op" or "ops".');
      const startRev = scene.revision;
      for (const op of ops) scene = applyStudio3DOp(scene, op);
      scene.revision = startRev + 1;
      fs.writeFileSync(file, JSON.stringify(scene, null, 2) + '\n', 'utf8');
      const evalRes = await buildStudio3DScene(scene, {
        solid: Boolean(args.solid),
        outGlb: typeof args.out_glb === 'string' && args.out_glb.trim() ? path.resolve(args.out_glb) : undefined,
      });
      const previewMode = evalRes.ok && (args.preview === 'bob' || args.preview === 'three' ? args.preview : args.preview ? true : null);
      const preview = previewMode ? await renderScenePreview(session, scene, previewMode) : null;
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [{
        type: 'text',
        text: toJson({
          ok: evalRes.ok,
          path: file,
          revision: scene.revision,
          objectCount: scene.objects.length,
          eval: compactEval(evalRes),
          ...(preview ? { previewPath: preview.path, previewEngine: preview.engine, markdown: mdImage(scene.name, preview.path) } : {}),
        }),
      }];
      if (preview?.inline) content.push(preview.inline);
      return { isError: !evalRes.ok, content };
    }

    if (name === 'studio3d_pipe') {
      const sourcePath = typeof args.path === 'string' && args.path.trim() ? path.resolve(args.path) : undefined;
      const rawPipe = typeof args.pipe === 'string' && args.pipe.trim()
        ? args.pipe
        : sourcePath
          ? fs.readFileSync(sourcePath, 'utf8')
          : '';
      if (!rawPipe) throw new Error('Provide either "pipe" (script text) or "path" (path to .pipe file).');
      const cwd = sourcePath ? path.dirname(sourcePath) : undefined;
      const prepend = Array.isArray(args.prepend)
        ? args.prepend.filter((p: unknown): p is string => typeof p === 'string' && Boolean(p.trim()))
        : undefined;
      const vars = args.vars && typeof args.vars === 'object' && !Array.isArray(args.vars)
        ? (args.vars as Record<string, number | string | boolean>)
        : undefined;
      const pipe = preprocessBobPipe(rawPipe, { cwd, prepend, vars });
      const renderPath = typeof args.render_path === 'string' && args.render_path.trim()
        ? path.resolve(args.render_path)
        : args.preview
          ? path.join(os.tmpdir(), `rubicon-pipe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`)
          : undefined;
      const outGlb = typeof args.out_glb === 'string' && args.out_glb.trim() ? path.resolve(args.out_glb) : undefined;
      const outStl = typeof args.out_stl === 'string' && args.out_stl.trim() ? path.resolve(args.out_stl) : undefined;
      const outObj = typeof args.out_obj === 'string' && args.out_obj.trim() ? path.resolve(args.out_obj) : undefined;
      const width = Math.max(128, Math.min(4096, Math.round(typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : 800)));
      const height = Math.max(128, Math.min(4096, Math.round(typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : 600)));
      const spp = Math.max(1, Math.min(512, Math.round(typeof args.spp === 'number' && Number.isFinite(args.spp) ? args.spp : 24)));
      const frames = Math.max(1, Math.min(240, Math.round(typeof args.frames === 'number' && Number.isFinite(args.frames) ? args.frames : 1)));
      const fps = typeof args.fps === 'number' && Number.isFinite(args.fps) ? Math.max(1, Math.min(60, Math.round(args.fps))) : undefined;
      const offloadDevice = (typeof args.offload_device === 'string' && args.offload_device.trim() ? args.offload_device.trim() : '')
        || process.env.RUBICON_OFFLOAD_DEVICE?.trim()
        || undefined;
      const preference: ExecutionTarget = args.execution === 'local' || args.execution === 'offload' ? args.execution : 'auto';
      const routing = classifyWorkload({
        kind: renderPath ? 'studio3d_render' : 'studio3d_build',
        width,
        height,
        spp,
        frames,
        hasOffloadPeer: Boolean(offloadDevice),
        preference,
      });

      if (routing.target === 'offload' && offloadDevice) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-auto-offload-'));
        const pullDir = path.join(tmpDir, 'out');
        try {
          const pipeFile = path.join(tmpDir, 'scene.pipe');
          const bundle = bundlePipeFiles(pipe, { cwd, stageDir: tmpDir });
          fs.writeFileSync(pipeFile, bundle.pipe, 'utf8');
          const remoteTargets: { remoteName: string; localPath: string; flag: '--out' | '--render' }[] = [];
          if (outGlb) remoteTargets.push({ remoteName: 'output.glb', localPath: outGlb, flag: '--out' });
          if (outStl) remoteTargets.push({ remoteName: 'output.stl', localPath: outStl, flag: '--out' });
          if (outObj) remoteTargets.push({ remoteName: 'output.obj', localPath: outObj, flag: '--out' });
          if (renderPath) {
            const renderExt = path.extname(renderPath).toLowerCase() === '.gif' ? '.gif' : '.png';
            remoteTargets.push({ remoteName: `render${renderExt}`, localPath: renderPath, flag: '--render' });
          }
          const cmdParts = ['bob codex', args.solid !== false ? '--solid' : ''];
          for (const t of remoteTargets) {
            if (t.flag === '--out') cmdParts.push(`--out ${t.remoteName}`);
            else cmdParts.push(`--render ${t.remoteName} --size ${width}x${height} --spp ${spp}`);
          }
          if (renderPath && frames > 1) cmdParts.push(`--frames ${frames}`);
          if (renderPath && fps !== undefined) cmdParts.push(`--fps ${fps}`);
          cmdParts.push('scene.pipe');
          const off = await offloadViaComputerLink({
            device: offloadDevice,
            via: 'auto',
            localInputFiles: [pipeFile, ...bundle.files],
            remoteCommand: cmdParts.filter(Boolean).join(' '),
            kind: renderPath ? 'render' : 'build',
            expectedOutputNames: remoteTargets.map((t) => t.remoteName),
            localOutputDir: pullDir,
            signal,
          });
          const written: string[] = [];
          for (const t of remoteTargets) {
            const fetched = path.join(pullDir, t.remoteName);
            if (fs.existsSync(fetched)) {
              fs.mkdirSync(path.dirname(t.localPath), { recursive: true });
              fs.copyFileSync(fetched, t.localPath);
              written.push(t.localPath);
            }
          }
          let blendInfo: { path: string; engine: string } | undefined;
          if (typeof args.out_blend === 'string' && args.out_blend.trim()) {
            blendInfo = await exportSceneToBlend(pipeFile, path.resolve(args.out_blend));
            written.push(blendInfo.path);
          }
          const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
            {
              type: 'text',
              text: toJson({
                ok: true,
                routing,
                device: offloadDevice,
                written,
                ...(renderPath && fs.existsSync(renderPath) ? { renderPath, markdown: mdImage('3D render', renderPath) } : {}),
                stdout: off.stdout.trim(),
                ...(blendInfo ? { blend: blendInfo } : {}),
              }),
            },
          ];
          if (args.return_image !== false && renderPath && fs.existsSync(renderPath)) {
            const img = await inlineImageFromFile(renderPath);
            if (img) content.push(img);
          }
          return { content };
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }

      const res = await evalBobPipe({
        pipe,
        cwd,
        solid: args.solid !== false,
        outGlb,
        outStl,
        outObj,
        renderPath,
        size: [width, height],
        spp,
        frames: typeof args.frames === 'number' ? frames : undefined,
        fps,
        signal,
      });
      let blendInfo: { path: string; engine: string } | undefined;
      if (res.ok && typeof args.out_blend === 'string' && args.out_blend.trim()) {
        const tmpPipe = path.join(os.tmpdir(), `rubicon-mcp-${Date.now()}.pipe`);
        fs.writeFileSync(tmpPipe, pipe, 'utf8');
        try {
          blendInfo = await exportSceneToBlend(tmpPipe, path.resolve(args.out_blend));
          res.written.push(blendInfo.path);
        } finally {
          fs.rmSync(tmpPipe, { force: true });
        }
      }
      const compact = compactEval(res, Boolean(args.include_pipe));
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        {
          type: 'text',
          text: toJson({
            ...compact,
            routing,
            ...(res.ok && renderPath && fs.existsSync(renderPath) ? { renderPath, markdown: mdImage('3D render', renderPath) } : {}),
            ...(blendInfo ? { blend: blendInfo } : {}),
          }),
        },
      ];
      if (res.ok && renderPath && args.return_image !== false) {
        const img = await inlineImageFromFile(renderPath);
        if (img) content.push(img);
      }
      return { isError: !res.ok, content };
    }

    if (name === 'studio3d_build_parts') {
      const vars = (raw: unknown) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, number | string | boolean> : undefined);
      const positive = (raw: unknown, field: string) => {
        const n = asNumber(raw, field);
        if (n !== undefined && !(n > 0)) throw new Error(`"${field}" must be more than 0.`);
        return n;
      };
      const names = (raw: unknown, field: string) => {
        if (raw === undefined || raw === null) return undefined;
        const list = typeof raw === 'string' ? [raw] : raw;
        if (!Array.isArray(list) || !list.every((p) => typeof p === 'string' && p.trim())) throw new Error(`"${field}" must be a list of names.`);
        return list as string[];
      };
      const res = await buildParts({
        folder: typeof args.folder === 'string' && args.folder.trim() ? args.folder : undefined,
        parts: Array.isArray(args.parts) ? args.parts.map((p: any) => ({
          name: p?.name, pipe: p?.pipe, path: p?.path, vars: vars(p?.vars),
          solid: typeof p?.solid === 'boolean' ? p.solid : undefined,
          seconds: positive(p?.seconds, 'seconds'), memoryMb: positive(p?.memory_mb, 'memory_mb'),
        })) : undefined,
        outDir: asString(args.out_dir, 'out_dir'),
        combined: typeof args.combined === 'string' && args.combined.trim() ? args.combined : undefined,
        prepend: names(args.prepend, 'prepend'),
        vars: vars(args.vars),
        only: names(args.only, 'only'),
        force: args.force === true,
        solid: args.solid !== false,
        seconds: positive(args.seconds, 'seconds'),
        memoryMb: positive(args.memory_mb, 'memory_mb'),
        workers: positive(args.workers, 'workers'),
        signal,
        onStart: (total, partNames) => {
          sink?.onStartParts?.(total, partNames);
        },
        onProgress: (done, total, partName, part) => {
          if (part) {
            sink?.onPart?.(done, total, {
              name: part.name,
              status: part.status,
              triangles: part.triangles,
              closed: part.closed,
              ms: part.ms,
              error: part.error,
              file: part.file,
            });
          } else {
            sink?.setProgress?.(`${done}/${total} parts · ${partName}`);
          }
        },
      });
      if (res.combined?.file) sink?.addArtifact?.(res.combined.file);
      return { isError: !res.ok, content: [{ type: 'text', text: toJson(args.full === true ? res : shortPartsResult(res)) }] };
    }

    if (name === 'studio3d_render') {
      const file = path.resolve(asString(args.path, 'path'));
      const engine = args.engine === 'three' ? 'three' : 'bob';
      const width = Math.max(128, Math.min(4096, Math.round(typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : 1024)));
      const height = Math.max(128, Math.min(4096, Math.round(typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : 768)));
      const spp = Math.max(1, Math.min(512, Math.round(typeof args.spp === 'number' && Number.isFinite(args.spp) ? args.spp : 24)));
      const returnImages = args.return_images !== false;

      if (engine === 'bob') {
        const pipe = file.endsWith('.pipe')
          ? preprocessBobPipe(fs.readFileSync(file, 'utf8'), { cwd: path.dirname(file) })
          : compileSceneToPipe(JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene).pipe;
        const outPath = typeof args.output_path === 'string' && args.output_path.trim()
          ? path.resolve(args.output_path)
          : path.join(os.tmpdir(), `rubicon-studio3d-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
        const offloadDevice = (typeof args.offload_device === 'string' && args.offload_device.trim() ? args.offload_device.trim() : '')
          || process.env.RUBICON_OFFLOAD_DEVICE?.trim()
          || undefined;
        const preference: ExecutionTarget = args.execution === 'local' || args.execution === 'offload' ? args.execution : 'auto';
        const routing = classifyWorkload({
          kind: 'studio3d_render',
          width,
          height,
          spp,
          frames: 1,
          hasOffloadPeer: Boolean(offloadDevice),
          preference,
        });

        if (routing.target === 'offload' && offloadDevice) {
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-render-offload-'));
          const pullDir = path.join(tmpDir, 'out');
          try {
            const pipeFile = path.join(tmpDir, 'scene.pipe');
            const bundle = bundlePipeFiles(pipe, { cwd: path.dirname(file), stageDir: tmpDir });
            fs.writeFileSync(pipeFile, bundle.pipe, 'utf8');
            const remoteName = path.extname(outPath).toLowerCase() === '.gif' ? 'render.gif' : 'render.png';
            const off = await offloadViaComputerLink({
              device: offloadDevice,
              via: 'auto',
              localInputFiles: [pipeFile, ...bundle.files],
              remoteCommand: `bob codex --render ${remoteName} --size ${width}x${height} --spp ${spp} scene.pipe`,
              kind: 'render',
              expectedOutputNames: [remoteName],
              localOutputDir: pullDir,
              signal,
            });
            const fetched = path.join(pullDir, remoteName);
            const written: string[] = [];
            if (fs.existsSync(fetched)) {
              fs.mkdirSync(path.dirname(outPath), { recursive: true });
              fs.copyFileSync(fetched, outPath);
              written.push(outPath);
            }
            const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
              {
                type: 'text',
                text: toJson({
                  ok: written.length > 0,
                  engine: 'bob',
                  routing,
                  device: offloadDevice,
                  written,
                  ...(written.length ? { renderPath: outPath, markdown: mdImage(path.basename(file), outPath) } : {}),
                  stdout: off.stdout.trim(),
                }),
              },
            ];
            if (written.length && returnImages) {
              const img = await inlineImageFromFile(outPath);
              if (img) content.push(img);
            }
            return { isError: written.length === 0, content };
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }

        const res = await evalBobPipe({
          pipe,
          cwd: path.dirname(file),
          renderPath: outPath,
          size: [width, height],
          spp,
          signal,
        });
        const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
          {
            type: 'text',
            text: toJson({
              ...compactEval(res),
              routing,
              ...(res.ok && fs.existsSync(outPath) ? { renderPath: outPath, markdown: mdImage(path.basename(file), outPath) } : {}),
            }),
          },
        ];
        if (res.ok && returnImages) {
          const img = await inlineImageFromFile(outPath);
          if (img) content.push(img);
        }
        return { isError: !res.ok, content };
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-s3d-'));
      try {
        const glb = path.join(tmpDir, 'scene.glb');
        const built = file.endsWith('.pipe')
          ? await evalBobPipe({ pipe: fs.readFileSync(file, 'utf8'), cwd: path.dirname(file), outGlb: glb })
          : await buildStudio3DScene(JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene, { outGlb: glb });
        if (!built.ok) return { isError: true, content: [{ type: 'text', text: toJson(compactEval(built)) }] };
        const views: ViewSpec[] = Array.isArray(args.views) && args.views.length ? args.views : ['iso', 'front', 'right', 'top'];
        const rendered = await session.render({
          file: glb,
          views,
          contactSheet: args.contact_sheet !== false && views.length > 1,
          width,
          height,
          outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
          includeData: returnImages,
          inlineFormat: 'auto',
        });
        const primary = rendered.sheet ?? rendered.images[0];
        const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
          {
            type: 'text',
            text: toJson({
              ok: true,
              engine: 'three',
              parts: built.parts,
              sheet: rendered.sheet ? summarizeImage(rendered.sheet) : undefined,
              images: rendered.images.map(summarizeImage),
              ...(primary ? { markdown: mdImage(path.basename(file), primary.path) } : {}),
            }),
          },
        ];
        if (returnImages) {
          const payload = primary?.inline ?? (primary?.base64 ? { base64: primary.base64, mimeType: primary.mimeType } : null);
          if (payload) content.push({ type: 'image', data: payload.base64, mimeType: payload.mimeType });
        }
        return { content };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    if (name === 'studio3d_export') {
      const file = path.resolve(asString(args.path, 'path'));
      const out = path.resolve(asString(args.output_path, 'output_path'));
      const ext = path.extname(out).toLowerCase();
      const scene = JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene;

      if (ext === '.pipe') {
        const { pipe } = compileSceneToPipe(scene);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, pipe, 'utf8');
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, written: [out] }, null, 2) }] };
      }
      if (ext === '.blend') {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-blend-'));
        try {
          const { pipe } = compileSceneToPipe(scene);
          const tmpPipe = path.join(tmpDir, 'scene.pipe');
          const tmpGlb = path.join(tmpDir, 'scene.glb');
          fs.writeFileSync(tmpPipe, pipe, 'utf8');
          const built = await buildStudio3DScene(scene, { solid: Boolean(args.solid), outGlb: tmpGlb });
          if (!built.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify(built, null, 2) }] };
          const blend = await exportSceneToBlend(built.engine === 'bob' ? tmpPipe : tmpGlb, out, { noGround: !scene.world.ground });
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, written: [blend.path], engine: blend.engine, parts: built.parts }, null, 2) }] };
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
      if (ext !== '.glb' && ext !== '.stl' && ext !== '.obj') {
        throw new Error('output_path extension must be .glb, .stl, .obj, .pipe, or .blend.');
      }
      const res = await buildStudio3DScene(scene, {
        solid: Boolean(args.solid),
        outGlb: ext === '.glb' ? out : undefined,
        outStl: ext === '.stl' ? out : undefined,
        outObj: ext === '.obj' ? out : undefined,
      });
      return { isError: !res.ok, content: [{ type: 'text', text: toJson(compactEval(res)) }] };
    }

    // ---------- Rubicon Local Photo Studio tools ----------
    if (name === 'photo_inspect') {
      const file = asString(args.path, 'path');
      const info = await inspectPhotoFile(file);
      return { content: [{ type: 'text', text: toJson(info) }] };
    }

    if (name === 'photo_edit') {
      const file = asString(args.path, 'path');
      const returnImage = args.return_image !== false;
      const wantCompare = Boolean(args.compare);
      const recipe = extractPhotoRecipe(args);
      const out = await editPhotoFile({
        ...recipe,
        inputPath: file,
        outputPath: typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path : undefined,
        overwrite: Boolean(args.overwrite),
        includePreview: returnImage && !wantCompare,
        previewMaxSize: typeof args.preview_max_size === 'number' ? args.preview_max_size : 1024,
      });
      const { preview, ...summary } = out;
      const cmp = wantCompare
        ? await comparePhotoFiles({
            beforePath: file,
            afterPath: out.outputPath,
            includePreview: returnImage,
          })
        : null;
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        {
          type: 'text',
          text: toJson({
            ...summary,
            markdown: mdImage(path.basename(out.outputPath), out.outputPath),
            ...(cmp ? { comparePath: cmp.outputPath, compareMarkdown: mdImage('Before | After', cmp.outputPath) } : {}),
          }),
        },
      ];
      if (returnImage) {
        const imgPayload = cmp?.preview ?? preview;
        if (imgPayload) content.push({ type: 'image', data: imgPayload.base64, mimeType: imgPayload.mimeType });
      }
      return { content };
    }

    if (name === 'photo_compare') {
      const beforePath = asString(args.before_path, 'before_path');
      const afterPath = asString(args.after_path, 'after_path');
      const returnImage = args.return_image !== false;
      const out = await comparePhotoFiles({
        beforePath,
        afterPath,
        outputPath: typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path : undefined,
        height: typeof args.height === 'number' ? args.height : 720,
        includePreview: returnImage,
      });
      const htmlPath = (args.html || typeof args.html_path === 'string')
        ? writePhotoCompareHtml({
            beforePath,
            afterPath,
            htmlPath: typeof args.html_path === 'string' && args.html_path.trim() ? args.html_path : undefined,
          })
        : undefined;
      const { preview, ...summary } = out;
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        {
          type: 'text',
          text: toJson({
            ...summary,
            markdown: mdImage('Before | After', out.outputPath),
            ...(htmlPath ? { htmlPath } : {}),
          }),
        },
      ];
      if (returnImage && preview) {
        content.push({ type: 'image', data: preview.base64, mimeType: preview.mimeType });
      }
      return { content };
    }

    if (name === 'photo_batch') {
      if (!Array.isArray(args.files) || !args.files.length) throw new Error('Provide non-empty "files" array.');
      const outputDir = asString(args.output_dir, 'output_dir');
      const recipe = extractPhotoRecipe(args);
      const res = await batchEditPhotos({
        files: args.files.map((f: unknown) => asString(f, 'files[]')),
        recipe,
        outputDir,
        suffix: typeof args.suffix === 'string' ? args.suffix : '-edited',
        overwrite: Boolean(args.overwrite),
      });
      return { isError: !res.ok, content: [{ type: 'text', text: toJson(res) }] };
    }

    // ---------- Rubicon Video Studio tools ----------
    if (name === 'studio_video_status') {
      const st = runtime.videoStudio().status(true);
      return { content: [{ type: 'text', text: toJson(st) }] };
    }

    if (name === 'studio_video_start') {
      const st = await runtime.videoStudio().start(true);
      const t3McpConfig = st.running && st.mcpUrl && st.mcpToken
        ? { name: 'rubicon-video', url: st.mcpUrl, headers: { Authorization: `Bearer ${st.mcpToken}` } }
        : null;
      return {
        isError: !st.running,
        content: [{ type: 'text', text: toJson({ ...st, ...(t3McpConfig ? { t3McpConfig } : {}) }) }],
      };
    }

    if (name === 'studio_video_stop') {
      await runtime.stopVideoStudio();
      return { content: [{ type: 'text', text: toJson(runtime.videoStudio().status(false)) }] };
    }

    // ---------- Computer Link & Tailscale offload tools ----------
    if (name === 'compute_route') {
      const kind = asString(args.kind, 'kind') as 'studio3d_build' | 'studio3d_render' | 'photo_edit' | 'photo_batch' | 'video_export' | 'command';
      const decision = classifyWorkload({
        kind,
        width: typeof args.width === 'number' ? args.width : undefined,
        height: typeof args.height === 'number' ? args.height : undefined,
        spp: typeof args.spp === 'number' ? args.spp : undefined,
        frames: typeof args.frames === 'number' ? args.frames : undefined,
        fileCount: typeof args.file_count === 'number' ? args.file_count : undefined,
        hasOffloadPeer: Boolean(args.has_offload_peer),
        preference: args.preference === 'local' || args.preference === 'offload' ? args.preference : 'auto',
      });
      return { content: [{ type: 'text', text: toJson(decision) }] };
    }

    if (name === 'compute_discover') {
      const probeRubicon = args.probe_rubicon !== false;
      const rubiconPort = typeof args.rubicon_port === 'number' ? args.rubicon_port : 8420;
      const cacheKey = `${probeRubicon}:${rubiconPort}`;
      const cached = !args.refresh ? runtime.discoverCache.get(cacheKey) : undefined;
      if (cached && Date.now() - cached.at < DISCOVER_CACHE_TTL_MS) {
        return { content: [{ type: 'text', text: toJson({ ...cached.value, cached: true }) }] };
      }
      const res = await discoverPeers({ probeRubicon, rubiconPort });
      runtime.discoverCache.set(cacheKey, { at: Date.now(), value: res });
      return { content: [{ type: 'text', text: toJson({ ...res, cached: false }) }] };
    }

    if (name === 'compute_offload_3d') {
      const device = asString(args.device, 'device');
      const pipe = typeof args.pipe === 'string' && args.pipe.trim()
        ? args.pipe
        : typeof args.path === 'string' && args.path.trim()
          ? (path.resolve(args.path).endsWith('.pipe')
              ? fs.readFileSync(path.resolve(args.path), 'utf8')
              : compileSceneToPipe(JSON.parse(fs.readFileSync(path.resolve(args.path), 'utf8')) as Studio3DScene).pipe)
          : '';
      if (!pipe) throw new Error('Provide either "path" (.r3d.json/.pipe) or inline "pipe".');
      const outPath = typeof args.output_path === 'string' && args.output_path.trim()
        ? path.resolve(args.output_path)
        : path.join(os.tmpdir(), `rubicon-offload-${Date.now()}.png`);
      const ext = path.extname(outPath).slice(1).toLowerCase() || 'png';
      const isRender = ext === 'png' || ext === 'gif';
      const w = Math.max(128, Math.min(4096, Math.round(typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : 1024)));
      const h = Math.max(128, Math.min(4096, Math.round(typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : 768)));
      const spp = Math.max(1, Math.min(512, Math.round(typeof args.spp === 'number' && Number.isFinite(args.spp) ? args.spp : 32)));
      const via: RouteVia = args.via === 'tailscale' || args.via === 'lan' ? args.via : 'auto';
      const res = await offloadBobPipe({
        device,
        via,
        pipe,
        cwd: typeof args.path === 'string' && args.path.trim() ? path.dirname(path.resolve(args.path)) : undefined,
        outPath,
        width: w,
        height: h,
        spp,
        solid: Boolean(args.solid),
        timeoutMs: typeof args.timeout_seconds === 'number' && args.timeout_seconds > 0 ? args.timeout_seconds * 1000 : undefined,
        signal,
      });
      const firstOut = res.outputs[0];
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        {
          type: 'text',
          text: toJson({
            ok: true,
            device,
            via,
            ran_on: res.ranOn,
            ...(res.runId ? { run_id: res.runId } : {}),
            ...(res.fallbackReason ? { fallback_reason: res.fallbackReason } : {}),
            outputs: res.outputs,
            ...(isRender && firstOut ? { markdown: mdImage('3D render', firstOut) } : {}),
            stdout: res.stdout.trim(),
          }),
        },
      ];
      if (args.return_image !== false && firstOut) {
        const img = await inlineImageFromFile(firstOut);
        if (img) content.push(img);
      }
      return { content };
    }

    if (name === 'compute_run') {
      const device = asString(args.device, 'device');
      const command = asString(args.command, 'command');
      const via: RouteVia = args.via === 'tailscale' || args.via === 'lan' ? args.via : 'auto';
      const outputDir = typeof args.output_dir === 'string' && args.output_dir.trim()
        ? path.resolve(args.output_dir)
        : fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-run-'));
      const res = await offloadViaComputerLink({
        device,
        via,
        kind: typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : undefined,
        timeoutMs: typeof args.timeout_seconds === 'number' && args.timeout_seconds > 0 ? args.timeout_seconds * 1000 : undefined,
        localFallback: args.local_fallback === true,
        localInputFiles: Array.isArray(args.input_files) ? args.input_files.map((f: unknown) => asString(f, 'input_files[]')) : [],
        remoteCommand: command,
        expectedOutputNames: Array.isArray(args.expected_outputs) ? args.expected_outputs.map((f: unknown) => asString(f, 'expected_outputs[]')) : [],
        localOutputDir: outputDir,
        signal,
      });
      return { content: [{ type: 'text', text: toJson({ ok: true, device, via, ran_on: res.target, run_id: res.runId, outputDir, outputs: res.outputs, stdout: res.stdout.trim(), stderr: res.stderr.trim() }) }] };
    }

    // ---------- Memory-Aware Async Job Queue tools ----------
    const enqueueOne = (spec: Record<string, any>) => {
      const toolName = asString(spec.tool, 'tool');
      if (!QUEUEABLE_TOOL_SET.has(toolName)) {
        throw new Error(`Tool "${toolName}" is not queueable. Supported: ${QUEUEABLE_MCP_TOOLS.join(', ')}.`);
      }
      const toolArgs = (spec.args && typeof spec.args === 'object' && !Array.isArray(spec.args))
        ? (spec.args as Record<string, any>)
        : {};
      const defaultOffloadDevice = process.env.RUBICON_OFFLOAD_DEVICE?.trim() || undefined;
      const profile = estimateWorkloadProfile(toolName, toolArgs, defaultOffloadDevice);
      const priority: JobPriority = spec.priority === 'high' || spec.priority === 'low' ? spec.priority : 'normal';
      const label = typeof spec.label === 'string' && spec.label.trim()
        ? spec.label.trim()
        : (typeof toolArgs.frames === 'number' && toolArgs.frames > 1 ? `${toolName} (${toolArgs.frames}f)` : toolName);
      const estimatedMemMb = typeof spec.estimated_mem_mb === 'number' && Number.isFinite(spec.estimated_mem_mb)
        ? spec.estimated_mem_mb
        : profile.estimatedMemMb;
      const timeoutMs = typeof spec.timeout_ms === 'number' && Number.isFinite(spec.timeout_ms)
        ? spec.timeout_ms
        : profile.timeoutMs;
      return runtime.jobQueue.submit<QueuedToolResult>({
        kind: toolName,
        label,
        lane: profile.lane,
        device: profile.device,
        priority,
        estimatedMemMb,
        timeoutMs,
        meta: { tool: toolName },
      }, async (jobSignal, jobCtx) => {
        const partsList: LiveJobPart[] = [];
        const artifactsList: LiveJobArtifact[] = [];
        const addArt = (filePath: string, customName?: string): LiveJobArtifact | null => {
          const art = makeFileArtifact(filePath, customName);
          if (!art) return null;
          const idx = artifactsList.findIndex((a) => a.path === art.path);
          if (idx >= 0) artifactsList[idx] = art;
          else artifactsList.push(art);
          return art;
        };
        const sink: LiveProgressSink = {
          onStartParts: (total) => {
            jobCtx.setProgress(`Building 0/${total} parts`);
            jobCtx.updateMeta({ progressDone: 0, progressTotal: total });
          },
          onPart: (done, total, part) => {
            let artifactId: string | undefined;
            if (part.file) {
              const art = addArt(part.file, `${part.name}${path.extname(part.file)}`);
              if (art) artifactId = art.id;
            }
            const entry: LiveJobPart = { ...part, ...(artifactId ? { artifactId } : {}) };
            const idx = partsList.findIndex((p) => p.name === part.name);
            if (idx >= 0) partsList[idx] = entry;
            else partsList.push(entry);
            jobCtx.setProgress(`${done}/${total} parts · ${part.name}`);
            jobCtx.updateMeta({
              progressDone: done,
              progressTotal: total,
              currentStep: part.name,
              parts: partsList.map((p) => ({ ...p })),
              artifacts: artifactsList.map((a) => ({ ...a })),
            });
          },
          setProgress: (note) => jobCtx.setProgress(note),
          addArtifact: (filePath, customName) => {
            if (addArt(filePath, customName)) {
              jobCtx.updateMeta({ artifacts: artifactsList.map((a) => ({ ...a })) });
            }
          },
        };
        const res = await callToolInTurn(session, runtime, toolName, toolArgs, jobSignal, sink, true);
        const textBlocks = (res.content ?? []).filter((c): c is { type: 'text'; text: string } => c.type === 'text');
        const imgBlocks = (res.content ?? []).filter((c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image').slice(0, 2);
        const rawText = textBlocks.map((b) => b.text).join('\n');
        if (res.isError) {
          throw new Error(rawText || `${toolName} failed.`);
        }
        let parsed: unknown;
        try {
          parsed = rawText ? JSON.parse(rawText) : undefined;
        } catch {
          parsed = undefined;
        }
        for (const art of collectToolArtifacts(parsed)) {
          if (art.path) addArt(art.path, art.name);
        }
        if (artifactsList.length) {
          jobCtx.updateMeta({ artifacts: artifactsList.map((a) => ({ ...a })) });
        }
        return {
          ...(parsed !== undefined ? { summary: parsed } : { text: rawText }),
          ...(imgBlocks.length ? { images: imgBlocks.map((i) => ({ data: i.data, mimeType: i.mimeType })) } : {}),
        };
      });
    };

    if (name === 'job_submit') {
      const job = enqueueOne(args);
      const queue = runtime.jobQueue.status({ limit: 0 });
      return { content: [{ type: 'text', text: toJson({ ok: true, job, queue }) }] };
    }

    if (name === 'job_submit_batch') {
      if (!Array.isArray(args.jobs) || !args.jobs.length) {
        throw new Error('Provide a non-empty "jobs" array.');
      }
      if (args.jobs.length > 32) {
        throw new Error('At most 32 jobs can be submitted per batch.');
      }
      const jobs = args.jobs.map((item: unknown) => {
        if (!item || typeof item !== 'object') throw new Error('Each batch entry must be an object with "tool".');
        return enqueueOne(item as Record<string, any>);
      });
      const queue = runtime.jobQueue.status({ limit: 0 });
      return { content: [{ type: 'text', text: toJson({ ok: true, count: jobs.length, jobs, queue }) }] };
    }

    if (name === 'job_status') {
      const jobId = asString(args.job_id, 'job_id');
      const job = runtime.jobQueue.get<QueuedToolResult>(jobId);
      if (!job) throw new Error(`Job not found: ${jobId}`);
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: toJson({ ok: true, job: stripJobImages(job) }) },
      ];
      if (args.return_image !== false && job.status === 'done' && job.result?.images?.length) {
        for (const img of job.result.images) {
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        }
      }
      return { content };
    }

    if (name === 'job_list') {
      const allowed: JobStatus[] = ['queued', 'running', 'done', 'failed', 'cancelled'];
      const status = typeof args.status === 'string' && allowed.includes(args.status as JobStatus)
        ? (args.status as JobStatus)
        : undefined;
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(100, Math.round(args.limit)))
        : 30;
      const snap = runtime.jobQueue.status({ status, limit });
      return {
        content: [{
          type: 'text',
          text: toJson({
            ...snap,
            jobs: snap.jobs.map((j) => stripJobImages(j as JobRecord<QueuedToolResult>)),
          }),
        }],
      };
    }

    if (name === 'job_wait') {
      const ids: string[] = [];
      if (typeof args.job_id === 'string' && args.job_id.trim()) ids.push(args.job_id.trim());
      if (Array.isArray(args.job_ids)) {
        for (const raw of args.job_ids) {
          if (typeof raw === 'string' && raw.trim() && !ids.includes(raw.trim())) ids.push(raw.trim());
        }
      }
      if (!ids.length) throw new Error('Provide "job_id" or non-empty "job_ids".');
      const mode = args.mode === 'any' ? 'any' : 'all';
      const timeoutMs = typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
        ? Math.max(50, Math.min(120_000, Math.round(args.timeout_ms)))
        : 30_000;
      const waited = await runtime.jobQueue.wait(ids, { mode, timeoutMs });
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        {
          type: 'text',
          text: toJson({
            ok: true,
            completed: waited.completed,
            timedOut: waited.timedOut,
            jobs: waited.jobs.map((j) => stripJobImages(j as JobRecord<QueuedToolResult>)),
          }),
        },
      ];
      if (args.return_images !== false) {
        let attached = 0;
        for (const j of waited.jobs as JobRecord<QueuedToolResult>[]) {
          if (j.status === 'done' && j.result?.images?.length) {
            for (const img of j.result.images) {
              if (attached >= 4) break;
              content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
              attached++;
            }
          }
        }
      }
      return { content };
    }

    if (name === 'job_cancel') {
      const jobId = asString(args.job_id, 'job_id');
      const cancelled = runtime.jobQueue.cancel(jobId);
      const job = runtime.jobQueue.get<QueuedToolResult>(jobId);
      if (!job) throw new Error(`Job not found: ${jobId}`);
      return { content: [{ type: 'text', text: toJson({ ok: true, cancelled, job: stripJobImages(job) }) }] };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    };
  }
}

async function runStdioServer() {
  const session = new ModelRenderSession();
  const cleanups: (() => Promise<void>)[] = [];
  const liveJobsDir = process.env.RUBICON_LIVE_JOBS === '0' ? undefined : liveJobsDirFor(defaultDataDir());
  const handle = createMcpHandler(session, { onCleanup: (fn) => cleanups.push(fn), liveJobsDir, heavyTurns: {} });
  let shuttingDown = false;
  const closeAll = () => Promise.allSettled([session.close(), ...cleanups.map((fn) => fn())]);
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void closeAll().finally(() => process.exit(code));
  };
  const writeResponse = (resp: JsonRpcResponse) => {
    if (shuttingDown || process.stdout.destroyed || process.stdout.writableEnded) return;
    process.stdout.write(JSON.stringify(resp) + '\n');
  };
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') shutdown(0);
    else shutdown(1);
  });
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const task = handle(msg)
        .then((response) => {
          if (response) writeResponse(response);
        })
        .catch((err) => {
          if (msg.id !== undefined && msg.id !== null) {
            writeResponse({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            });
          }
        })
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
    });
    rl.once('close', () => resolve());
  });

  if (inFlight.size) await Promise.allSettled(inFlight);
  await closeAll();
}

export function startMcpServer() {
  runStdioServer().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startMcpServer();
