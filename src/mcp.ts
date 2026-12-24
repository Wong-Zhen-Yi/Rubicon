// Zero-dependency Rubicon MCP (Model Context Protocol) stdio server for AI agents.
// Exposes studio-lit 3D model snapshot, contact-sheet, turntable GIF, and geometry inspection tools
// backed by Rubicon's Three.js renderer (src/model-render.ts). Never touches Rubicon's library or port 8420.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ModelRenderSession, VIEW_PRESETS, type ViewSpec } from './model-render.ts';

const PROTOCOL_VERSION = '2024-11-05';

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export const MCP_TOOLS = [
  {
    name: 'render_3d_model',
    description:
      'Take studio-lit PNG/JPEG pictures of a local 3D model (.glb, .gltf, .obj, .stl, .ply, .fbx, .dae, .3mf, .amf, .3ds, .usdz, .wrl, .vox, .lwo, .blend) using Rubicon\'s Three.js renderer. Supports named camera angles, custom azimuth/elevation, close-up region/mesh framing (focus, y_range, target, zoom), mesh visibility filters (only, hide), Blender .blend frame and view_layer selection, grid or horizontal-row contact sheets, wireframe, X-ray rig/bones, floor grid, and transparent backgrounds. Saves full-resolution image files to disk and returns bounded inline previews.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the local 3D model file to photograph.',
        },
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
        contact_sheet: {
          type: 'boolean',
          description: 'When true and multiple views are requested, composite all views into one contact sheet image.',
          default: false,
        },
        layout: {
          type: 'string',
          enum: ['grid', 'row'],
          description: 'Contact sheet layout: "grid" (default) or "row" (single horizontal strip).',
          default: 'grid',
        },
        columns: {
          type: 'integer',
          minimum: 1,
          description: 'Optional contact sheet column count override.',
        },
        labels: {
          type: 'boolean',
          description: 'Draw view name badges on contact sheet tiles (default: true).',
          default: true,
        },
        width: {
          type: 'integer',
          description: 'Output width in pixels (128-4096, default 1024).',
          minimum: 128,
          maximum: 4096,
          default: 1024,
        },
        height: {
          type: 'integer',
          description: 'Output height in pixels (128-4096, defaults to width).',
          minimum: 128,
          maximum: 4096,
        },
        format: {
          type: 'string',
          enum: ['png', 'jpeg'],
          description: 'Disk output image format (default: "png").',
          default: 'png',
        },
        wireframe: {
          type: 'boolean',
          description: 'Draw wireframe mesh overlay.',
          default: false,
        },
        rig: {
          type: 'boolean',
          description: 'Show X-ray armature/bone overlay if the model is rigged.',
          default: false,
        },
        grid: {
          type: 'boolean',
          description: 'Show studio floor grid.',
          default: false,
        },
        background: {
          type: 'string',
          description: 'Background hex color (e.g. "#1d2027", "#ffffff") or "transparent" (PNG only).',
        },
        animation: {
          oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }],
          description: 'Optional animation or pose clip name or 0-based index to select before capturing.',
        },
        animation_time: {
          type: 'number',
          description: 'Seek animation clip to this timestamp in seconds before capturing.',
        },
        focus: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Mesh/node name or list of names/substrings to frame tightly for close-up inspection (keeps surrounding meshes visible for context).',
        },
        y_range: {
          type: 'array',
          items: { type: 'number', minimum: 0, maximum: 1 },
          minItems: 2,
          maxItems: 2,
          description: 'Normalized vertical height slice [minFrac, maxFrac] (0..1) of the model to frame tightly (e.g. [0.45, 0.65] for a waist close-up).',
        },
        target: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description: 'Explicit camera look-at target [x, y, z] in model space (matches bounds.center from inspect_3d_model).',
        },
        zoom: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 50,
          description: 'Camera zoom multiplier (e.g. 2.0 moves the camera 2x closer).',
        },
        only: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Only render meshes/objects whose name or ancestor group matches any of these names or substrings.',
        },
        hide: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Hide meshes/objects whose name or ancestor group matches any of these names or substrings.',
        },
        frame: {
          type: 'number',
          description: 'Blender .blend timeline frame to evaluate and freeze before exporting (ignored for non-.blend files).',
        },
        view_layer: {
          type: 'string',
          description: 'Blender .blend view layer name to activate and export visible objects from (ignored for non-.blend files).',
        },
        output_path: {
          type: 'string',
          description: 'Optional output file path (used for single-view image or contact sheet).',
        },
        output_dir: {
          type: 'string',
          description: 'Optional output directory for rendered images (defaults to a temp folder).',
        },
        return_images: {
          type: 'boolean',
          description: 'Include inline MCP image content blocks so the agent can visually inspect the render (default: true).',
          default: true,
        },
        inline_max_size: {
          type: 'integer',
          minimum: 64,
          maximum: 4096,
          description: 'Maximum longest pixel dimension for inline MCP image previews (full-res files are still saved to disk). Defaults to 1280 for contact sheets, 1024 for single views, and 768 for multi-view sets.',
        },
        inline_format: {
          type: 'string',
          enum: ['auto', 'png', 'jpeg'],
          description: 'Inline MCP preview encoding: "auto" (default: keeps small PNGs untouched, downscales/JPEG-encodes large or multi-view previews), "jpeg", or "png".',
          default: 'auto',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'render_3d_turntable',
    description:
      'Render a looping 360-degree animated turntable GIF of a local 3D model file and return the saved file path.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the local 3D model file.',
        },
        output_path: {
          type: 'string',
          description: 'Optional output .gif path (defaults to a temp folder).',
        },
        size: {
          type: 'integer',
          description: 'Square GIF dimension in pixels (128-1024, default 480).',
          minimum: 128,
          maximum: 1024,
          default: 480,
        },
        frames: {
          type: 'integer',
          description: 'Number of turntable frames (8-72, default 30).',
          minimum: 8,
          maximum: 72,
          default: 30,
        },
        animation: {
          oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }],
          description: 'Optional animation or pose clip name or 0-based index to play during the turntable.',
        },
        only: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Only render meshes/objects matching these names or substrings.',
        },
        hide: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Hide meshes/objects matching these names or substrings.',
        },
        frame: {
          type: 'number',
          description: 'Blender .blend timeline frame to evaluate before exporting.',
        },
        view_layer: {
          type: 'string',
          description: 'Blender .blend view layer name to export visible objects from.',
        },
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
        path: {
          type: 'string',
          description: 'Path to the local 3D model file.',
        },
        frame: {
          type: 'number',
          description: 'Optional Blender .blend timeline frame to evaluate before inspecting.',
        },
        view_layer: {
          type: 'string',
          description: 'Optional Blender .blend view layer name to inspect.',
        },
      },
      required: ['path'],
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

async function callTool(session: ModelRenderSession, name: string, args: Record<string, any>) {
  try {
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
      return {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
      };
    }

    if (name === 'inspect_3d_model') {
      const file = asString(args.path, 'path');
      const out = await session.inspect(file, {
        frame: typeof args.frame === 'number' ? args.frame : undefined,
        viewLayer: typeof args.view_layer === 'string' && args.view_layer.trim() ? args.view_layer.trim() : undefined,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
      };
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
  const shutdown = () => {
    void session.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
      process.stdout.write(JSON.stringify(errResp) + '\n');
      continue;
    }
    const response = await handle(msg);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }
  await session.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStdioServer().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
