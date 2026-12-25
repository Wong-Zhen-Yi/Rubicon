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
import { ModelRenderSession, VIEW_PRESETS, type ViewSpec } from './model-render.ts';
import {
  classifyWorkload,
  discoverPeers,
  offloadViaComputerLink,
  shellQuote,
  type ExecutionTarget,
  type RouteVia,
} from './compute-link.ts';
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
import {
  buildStudio3DScene,
  evalBobPipe,
  exportSceneToBlend,
  findBlenderBinary,
  findBobBinary,
} from './studio3d/engine.ts';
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

export const MCP_TOOLS = [
  // ---------- 3D Model Inspection & Three.js Studio Rendering ----------
  {
    name: 'render_3d_model',
    description:
      'Take studio-lit PNG/JPEG pictures of a local 3D model (.glb, .gltf, .obj, .stl, .ply, .fbx, .dae, .3mf, .amf, .3ds, .usdz, .wrl, .vox, .lwo, .blend) using Rubicon\'s Three.js renderer. Supports named camera angles, custom azimuth/elevation, close-up region/mesh framing (focus, y_range, target, zoom), mesh visibility filters (only, hide), Blender .blend frame and view_layer selection, grid or horizontal-row contact sheets, wireframe, X-ray rig/bones, floor grid, and transparent backgrounds. Saves full-resolution image files to disk and returns bounded inline previews.',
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
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }], description: 'Optional animation or pose clip name or 0-based index to select before capturing.' },
        animation_time: { type: 'number', description: 'Seek animation clip to this timestamp in seconds before capturing.' },
        focus: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Mesh/node name or list of names/substrings to frame tightly for close-up inspection (keeps surrounding meshes visible for context).' },
        y_range: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 2, maxItems: 2, description: 'Normalized vertical height slice [minFrac, maxFrac] (0..1) of the model to frame tightly.' },
        target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Explicit camera look-at target [x, y, z] in model space.' },
        zoom: { type: 'number', exclusiveMinimum: 0, maximum: 50, description: 'Camera zoom multiplier.' },
        only: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Only render meshes/objects matching these names or substrings.' },
        hide: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'Hide meshes/objects matching these names or substrings.' },
        frame: { type: 'number', description: 'Blender .blend timeline frame to evaluate and freeze before exporting.' },
        view_layer: { type: 'string', description: 'Blender .blend view layer name to activate and export visible objects from.' },
        output_path: { type: 'string', description: 'Optional output file path (used for single-view image or contact sheet).' },
        output_dir: { type: 'string', description: 'Optional output directory for rendered images.' },
        return_images: { type: 'boolean', description: 'Include inline MCP image content blocks (default: true).', default: true },
        inline_max_size: { type: 'integer', minimum: 64, maximum: 4096, description: 'Maximum longest pixel dimension for inline MCP image previews.' },
        inline_format: { type: 'string', enum: ['auto', 'png', 'jpeg'], default: 'auto', description: 'Inline MCP preview encoding.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'render_3d_turntable',
    description: 'Render a looping 360-degree animated turntable GIF of a local 3D model file and return the saved file path.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file.' },
        output_path: { type: 'string', description: 'Optional output .gif path.' },
        size: { type: 'integer', minimum: 128, maximum: 1024, default: 480 },
        frames: { type: 'integer', minimum: 8, maximum: 72, default: 30 },
        animation: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] },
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
    description:
      'Inspect a local 3D model file and return its format, file size, bounding box dimensions, mesh/triangle/vertex counts, mesh and group names (for focus/only/hide filtering), rig/bone count, and animation clips.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the local 3D model file.' },
        frame: { type: 'number', description: 'Optional Blender .blend timeline frame to evaluate before inspecting.' },
        view_layer: { type: 'string', description: 'Optional Blender .blend view layer name to inspect.' },
      },
      required: ['path'],
    },
  },

  // ---------- Rubicon 3D Studio (Blender + Bob Hybrid Modeling & Path-Tracing) ----------
  {
    name: 'studio3d_spec',
    description:
      'Return the compact 1-screen Rubicon 3D Studio reference covering primitives, Blender-style modifier stack, material presets, scene operations, Bob-Pipe fast syntax, and available local engines (Bob / Blender).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'studio3d_create',
    description:
      'Create a new Rubicon 3D Studio scene file (.r3d.json) from empty or a starter preset, compiling it to Bob-Pipe and returning its structure.',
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
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_inspect',
    description:
      'Inspect a Rubicon 3D Studio .r3d.json scene or Bob .pipe script. Evaluates geometry with watertight/non-manifold/volume/bbox checks per named part.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a .r3d.json or .pipe file.' },
        solid: { type: 'boolean', description: 'Require one watertight closed solid per named part.', default: false },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_edit',
    description:
      'Apply one or more atomic Blender-style scene operations (add_object, update_object, transform_object, duplicate_object, delete_object, add_modifier, update_modifier, remove_modifier, reorder_modifier, set_material, boolean_op, add_light, update_light, delete_light, set_camera, set_world, set_render, set_animation, set_pipe, set_meta, load_preset, clear_scene) to a .r3d.json file and run solid geometry checks.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the .r3d.json scene file.' },
        op: { type: 'object', description: 'Single Studio3DOp object.' },
        ops: { type: 'array', items: { type: 'object' }, description: 'Array of Studio3DOp objects applied atomically.' },
        expected_revision: { type: 'integer', description: 'Optional optimistic-concurrency revision check.' },
        solid: { type: 'boolean', description: 'Verify every named part is a watertight solid.', default: false },
        out_glb: { type: 'string', description: 'Optional path to immediately export the updated scene as GLB.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_pipe',
    description:
      'PREFERRED FOR SMALL 3D JOBS: Ultra-fast local Rubicon/Bob modeling & rendering (~3-20ms for solid builds, <2s for quick previews). Evaluates a concise Bob-Pipe script with optional --solid watertight checks, exports .glb/.stl/.obj/.blend, and optionally renders PNG/GIF with an inline preview. Supports execution="auto" (default: runs small builds/previews locally on Rubicon, and offloads heavy high-SPP/4K/animated renders to offload_device via Computer Link when provided).',
    inputSchema: {
      type: 'object',
      properties: {
        pipe: { type: 'string', description: 'Inline Bob-Pipe script source.' },
        path: { type: 'string', description: 'Alternative: path to an existing .pipe script file.' },
        solid: { type: 'boolean', description: 'Require one watertight closed shell per named part.', default: true },
        out_glb: { type: 'string', description: 'Optional output .glb path.' },
        out_stl: { type: 'string', description: 'Optional output .stl path.' },
        out_obj: { type: 'string', description: 'Optional output .obj path.' },
        out_blend: { type: 'string', description: 'Optional output editable Blender .blend path (requires Blender).' },
        render_path: { type: 'string', description: 'Optional path-traced render output (.png or .gif).' },
        width: { type: 'integer', minimum: 128, maximum: 4096, default: 800 },
        height: { type: 'integer', minimum: 128, maximum: 4096, default: 600 },
        spp: { type: 'integer', minimum: 1, maximum: 512, default: 24 },
        frames: { type: 'integer', minimum: 1, maximum: 240 },
        fps: { type: 'integer', minimum: 1, maximum: 60 },
        execution: { type: 'string', enum: ['auto', 'local', 'offload'], default: 'auto', description: '"auto" (default) runs small builds/previews locally on Rubicon and offloads heavy renders when offload_device is set.' },
        offload_device: { type: 'string', description: 'Optional Computer Link / Tailscale device name used when execution routes to offload.' },
        return_image: { type: 'boolean', description: 'Return inline MCP image preview when render_path is produced (default: true).', default: true },
      },
    },
  },
  {
    name: 'studio3d_render',
    description:
      'Render a Rubicon 3D Studio scene (.r3d.json) or .pipe script using either Bob\'s photoreal path tracer (engine: "bob") or Rubicon\'s fast Three.js multi-view studio contact sheet (engine: "three"). Returns saved file paths and inline image previews.',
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
        return_images: { type: 'boolean', default: true },
      },
      required: ['path'],
    },
  },
  {
    name: 'studio3d_export',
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
    description:
      'PREFERRED FOR SMALL PHOTO JOBS: Fast local non-destructive photo editing on Rubicon (<500ms, zero external dependencies). Supports crop, rotate/straighten, flip, resize, exposure/brightness/contrast/saturation/gamma/temperature/tint/highlights/shadows/hue, auto-levels, sharpen, blur, denoise, vignette, artistic presets, border, text/watermark, and format conversion. Saves to a new output file and returns an inline visual preview.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Source photo file path.' },
        output_path: { type: 'string', description: 'Destination photo path (defaults to a temp file; never overwrites source unless overwrite: true).' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing output_path (default: false).', default: false },
        return_image: { type: 'boolean', description: 'Include bounded inline image preview so you can visually verify the edit (default: true).', default: true },
        preview_max_size: { type: 'integer', minimum: 128, maximum: 2048, default: 1024 },
        ...PHOTO_RECIPE_PROPERTIES,
      },
      required: ['path'],
    },
  },
  {
    name: 'photo_compare',
    description:
      'Create a side-by-side Before | After comparison image of two local photos and return an inline preview so you can visually inspect edits.',
    inputSchema: {
      type: 'object',
      properties: {
        before_path: { type: 'string', description: 'Original photo path.' },
        after_path: { type: 'string', description: 'Edited photo path.' },
        output_path: { type: 'string', description: 'Optional output comparison image path.' },
        height: { type: 'integer', minimum: 128, maximum: 2048, default: 720 },
        return_image: { type: 'boolean', default: true },
      },
      required: ['before_path', 'after_path'],
    },
  },
  {
    name: 'photo_batch',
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

  // ---------- Computer Link & Tailscale Job Offloading ----------
  {
    name: 'compute_route',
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
    description:
      'Discover peers on the same Tailscale network and check which computers are hosting Computer Link (`cl`) or running Rubicon so you can offload heavy 3D/photo/command jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        probe_rubicon: { type: 'boolean', description: 'Probe online Tailscale peers for a running Rubicon server (default: true).', default: true },
        rubicon_port: { type: 'integer', default: 8420, description: 'Port to probe for peer Rubicon instances.' },
      },
    },
  },
  {
    name: 'compute_offload_3d',
    description:
      'Offload a heavy 3D Bob-Pipe or .r3d.json build/path-trace render to another computer via Computer Link (`cl send` / `cl run` / `cl get`) over Tailscale or LAN, retrieve outputs locally, and return an inline preview.',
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
        ssh_user: { type: 'string', description: 'Optional SSH username on the remote computer.' },
        return_image: { type: 'boolean', default: true },
      },
      required: ['device'],
    },
  },
  {
    name: 'compute_run',
    description:
      'Offload a command to another computer over Computer Link (`cl run`) on Tailscale/LAN, with optional input file staging (`cl send`) and output file retrieval (`cl get`).',
    inputSchema: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Target Computer Link / Tailscale device name or IP.' },
        command: { type: 'string', description: 'Command to run inside the remote staging directory.' },
        input_files: { type: 'array', items: { type: 'string' }, description: 'Optional local files to send before running.' },
        expected_outputs: { type: 'array', items: { type: 'string' }, description: 'Optional output filenames in the remote staging dir to pull back.' },
        output_dir: { type: 'string', description: 'Local directory for retrieved output files (defaults to temp dir).' },
        via: { type: 'string', enum: ['auto', 'tailscale', 'lan'], default: 'auto' },
        ssh_user: { type: 'string' },
      },
      required: ['device', 'command'],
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

export function createMcpHandler(session: ModelRenderSession) {
  const serverInfo = { name: 'rubicon', version: readVersion() };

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
        const result = await callTool(session, name, args);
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

function asNumberTriple(value: unknown, field: string): [number, number, number] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length !== 3 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error(`Invalid "${field}": expected a 3-number array [x, y, z].`);
  }
  return [value[0], value[1], value[2]];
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

async function callTool(session: ModelRenderSession, name: string, args: Record<string, any>) {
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
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
        outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
        outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
        includeData: returnImages,
        ...(returnImages ? {
          inlineFormat,
          inlineMaxSize: typeof args.inline_max_size === 'number' ? args.inline_max_size : undefined,
        } : {}),
      });

      const summary = {
        file: out.file,
        format: out.format,
        ...(out.sheet ? { sheet: summarizeImage({ ...out.sheet, view: undefined }) } : {}),
        images: out.images.map((img) => summarizeImage(img)),
        meta: out.meta,
      };
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: JSON.stringify(summary, null, 2) },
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

    if (name === 'render_3d_turntable') {
      const file = asString(args.path, 'path');
      const out = await session.turntable({
        file,
        outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
        size: typeof args.size === 'number' ? args.size : undefined,
        frames: typeof args.frames === 'number' ? args.frames : undefined,
        animation: (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined,
        only: asNameFilter(args.only),
        hide: asNameFilter(args.hide),
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
      });
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    }

    if (name === 'inspect_3d_model') {
      const file = asString(args.path, 'path');
      const out = await session.inspect(file, {
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
      });
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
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
      const { pipe } = compileSceneToPipe(scene);
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, path: file, scene, pipe }, null, 2) }],
      };
    }

    if (name === 'studio3d_inspect') {
      const file = path.resolve(asString(args.path, 'path'));
      if (file.endsWith('.pipe')) {
        const pipe = fs.readFileSync(file, 'utf8');
        const res = await evalBobPipe({ pipe, solid: Boolean(args.solid) });
        return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }
      const scene = JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene;
      const res = await buildStudio3DScene(scene, { solid: Boolean(args.solid) });
      return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, scene, eval: res }, null, 2) }] };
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
      return {
        isError: !evalRes.ok,
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: evalRes.ok, path: file, revision: scene.revision, objectCount: scene.objects.length, eval: evalRes }, null, 2),
        }],
      };
    }

    if (name === 'studio3d_pipe') {
      const pipe = typeof args.pipe === 'string' && args.pipe.trim()
        ? args.pipe
        : typeof args.path === 'string' && args.path.trim()
          ? fs.readFileSync(path.resolve(args.path), 'utf8')
          : '';
      if (!pipe) throw new Error('Provide either "pipe" (script text) or "path" (path to .pipe file).');
      const renderPath = typeof args.render_path === 'string' && args.render_path.trim() ? path.resolve(args.render_path) : undefined;
      const outGlb = typeof args.out_glb === 'string' && args.out_glb.trim() ? path.resolve(args.out_glb) : undefined;
      const outStl = typeof args.out_stl === 'string' && args.out_stl.trim() ? path.resolve(args.out_stl) : undefined;
      const outObj = typeof args.out_obj === 'string' && args.out_obj.trim() ? path.resolve(args.out_obj) : undefined;
      const width = Math.max(128, Math.min(4096, Math.round(typeof args.width === 'number' && Number.isFinite(args.width) ? args.width : 800)));
      const height = Math.max(128, Math.min(4096, Math.round(typeof args.height === 'number' && Number.isFinite(args.height) ? args.height : 600)));
      const spp = Math.max(1, Math.min(512, Math.round(typeof args.spp === 'number' && Number.isFinite(args.spp) ? args.spp : 24)));
      const frames = Math.max(1, Math.min(240, Math.round(typeof args.frames === 'number' && Number.isFinite(args.frames) ? args.frames : 1)));
      const fps = typeof args.fps === 'number' && Number.isFinite(args.fps) ? Math.max(1, Math.min(60, Math.round(args.fps))) : undefined;
      const offloadDevice = typeof args.offload_device === 'string' && args.offload_device.trim() ? args.offload_device.trim() : undefined;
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
          fs.writeFileSync(pipeFile, pipe, 'utf8');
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
            if (t.flag === '--out') cmdParts.push(`--out ${shellQuote(t.remoteName)}`);
            else cmdParts.push(`--render ${shellQuote(t.remoteName)} --size ${width}x${height} --spp ${spp}`);
          }
          if (renderPath && frames > 1) cmdParts.push(`--frames ${frames}`);
          if (renderPath && fps !== undefined) cmdParts.push(`--fps ${fps}`);
          cmdParts.push('scene.pipe');
          const off = await offloadViaComputerLink({
            device: offloadDevice,
            via: 'auto',
            localInputFiles: [pipeFile],
            remoteCommand: cmdParts.filter(Boolean).join(' '),
            expectedOutputNames: remoteTargets.map((t) => t.remoteName),
            localOutputDir: pullDir,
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
            { type: 'text', text: JSON.stringify({ ok: true, routing, device: offloadDevice, written, stdout: off.stdout.trim(), ...(blendInfo ? { blend: blendInfo } : {}) }, null, 2) },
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
        solid: args.solid !== false,
        outGlb,
        outStl,
        outObj,
        renderPath,
        size: [width, height],
        spp,
        frames: typeof args.frames === 'number' ? frames : undefined,
        fps,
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
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: JSON.stringify({ ...res, routing, ...(blendInfo ? { blend: blendInfo } : {}) }, null, 2) },
      ];
      if (res.ok && renderPath && args.return_image !== false) {
        const img = await inlineImageFromFile(renderPath);
        if (img) content.push(img);
      }
      return { isError: !res.ok, content };
    }

    if (name === 'studio3d_render') {
      const file = path.resolve(asString(args.path, 'path'));
      const engine = args.engine === 'three' ? 'three' : 'bob';
      const width = typeof args.width === 'number' ? args.width : 1024;
      const height = typeof args.height === 'number' ? args.height : 768;
      const returnImages = args.return_images !== false;

      if (engine === 'bob') {
        const pipe = file.endsWith('.pipe')
          ? fs.readFileSync(file, 'utf8')
          : compileSceneToPipe(JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene).pipe;
        const outPath = typeof args.output_path === 'string' && args.output_path.trim()
          ? path.resolve(args.output_path)
          : path.join(os.tmpdir(), `rubicon-studio3d-${Date.now()}.png`);
        const res = await evalBobPipe({
          pipe,
          renderPath: outPath,
          size: [width, height],
          spp: typeof args.spp === 'number' ? args.spp : 24,
        });
        const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
          { type: 'text', text: JSON.stringify(res, null, 2) },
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
          ? await evalBobPipe({ pipe: fs.readFileSync(file, 'utf8'), outGlb: glb })
          : await buildStudio3DScene(JSON.parse(fs.readFileSync(file, 'utf8')) as Studio3DScene, { outGlb: glb });
        if (!built.ok) return { isError: true, content: [{ type: 'text', text: JSON.stringify(built, null, 2) }] };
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
        const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
          { type: 'text', text: JSON.stringify({ ok: true, engine: 'three', parts: built.parts, sheet: rendered.sheet ? summarizeImage(rendered.sheet) : undefined, images: rendered.images.map(summarizeImage) }, null, 2) },
        ];
        if (returnImages) {
          const primary = rendered.sheet ?? rendered.images[0];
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
      return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    // ---------- Rubicon Local Photo Studio tools ----------
    if (name === 'photo_inspect') {
      const file = asString(args.path, 'path');
      const info = await inspectPhotoFile(file);
      return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
    }

    if (name === 'photo_edit') {
      const file = asString(args.path, 'path');
      const returnImage = args.return_image !== false;
      const recipe = extractPhotoRecipe(args);
      const out = await editPhotoFile({
        ...recipe,
        inputPath: file,
        outputPath: typeof args.output_path === 'string' && args.output_path.trim() ? args.output_path : undefined,
        overwrite: Boolean(args.overwrite),
        includePreview: returnImage,
        previewMaxSize: typeof args.preview_max_size === 'number' ? args.preview_max_size : 1024,
      });
      const { preview, ...summary } = out;
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: JSON.stringify(summary, null, 2) },
      ];
      if (returnImage && preview) {
        content.push({ type: 'image', data: preview.base64, mimeType: preview.mimeType });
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
      const { preview, ...summary } = out;
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: JSON.stringify(summary, null, 2) },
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
      return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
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
      return { content: [{ type: 'text', text: JSON.stringify(decision, null, 2) }] };
    }

    if (name === 'compute_discover') {
      const res = await discoverPeers({
        probeRubicon: args.probe_rubicon !== false,
        rubiconPort: typeof args.rubicon_port === 'number' ? args.rubicon_port : 8420,
      });
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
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
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-mcp-offload-'));
      try {
        const pipeFile = path.join(tmpDir, 'scene.pipe');
        fs.writeFileSync(pipeFile, pipe, 'utf8');
        const outName = path.basename(outPath);
        const remoteCommand = [
          'bob codex',
          args.solid ? '--solid' : '',
          isRender ? `--render ${shellQuote(outName)} --size ${w}x${h} --spp ${spp}` : `--out ${shellQuote(outName)}`,
          'scene.pipe',
        ].filter(Boolean).join(' ');
        const res = await offloadViaComputerLink({
          device,
          via,
          sshUser: typeof args.ssh_user === 'string' && args.ssh_user.trim() ? args.ssh_user.trim() : undefined,
          localInputFiles: [pipeFile],
          remoteCommand,
          expectedOutputNames: [outName],
          localOutputDir: path.dirname(outPath),
        });
        const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
          { type: 'text', text: JSON.stringify({ ok: true, device, via, outputs: res.outputs, stdout: res.stdout.trim() }, null, 2) },
        ];
        if (args.return_image !== false && res.outputs[0]) {
          const img = await inlineImageFromFile(res.outputs[0]);
          if (img) content.push(img);
        }
        return { content };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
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
        sshUser: typeof args.ssh_user === 'string' && args.ssh_user.trim() ? args.ssh_user.trim() : undefined,
        localInputFiles: Array.isArray(args.input_files) ? args.input_files.map((f: unknown) => asString(f, 'input_files[]')) : [],
        remoteCommand: command,
        expectedOutputNames: Array.isArray(args.expected_outputs) ? args.expected_outputs.map((f: unknown) => asString(f, 'expected_outputs[]')) : [],
        localOutputDir: outputDir,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, device, via, outputDir, outputs: res.outputs, stdout: res.stdout.trim(), stderr: res.stderr.trim() }, null, 2) }] };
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
  const handle = createMcpHandler(session);
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void session.close().finally(() => process.exit(code));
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
  await session.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStdioServer().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
