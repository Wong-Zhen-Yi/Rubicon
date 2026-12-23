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
      'Take studio-lit PNG/JPEG pictures of a local 3D model (.glb, .gltf, .obj, .stl, .ply, .fbx, .dae, .3mf, .amf, .3ds, .usdz, .wrl, .vox, .lwo, .blend) using Rubicon\'s Three.js renderer. Supports named camera angles, custom azimuth/elevation, labeled multi-angle contact sheets, wireframe, X-ray rig/bones, floor grid, and transparent backgrounds. Saves image files to disk and returns both file paths and image previews.',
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
          description: 'When true and multiple views are requested, composite all views into one labeled contact sheet image.',
          default: false,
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
          description: 'Image format (default: "png").',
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
      },
      required: ['path'],
    },
  },
  {
    name: 'inspect_3d_model',
    description:
      'Inspect a local 3D model file and return its format, file size, bounding box dimensions, mesh/triangle/vertex counts, rig/bone count, and animation clips.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the local 3D model file.',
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

async function callTool(session: ModelRenderSession, name: string, args: Record<string, any>) {
  try {
    if (name === 'render_3d_model') {
      const file = asString(args.path, 'path');
      const returnImages = args.return_images !== false;
      const contactSheet = Boolean(args.contact_sheet);
      const views = Array.isArray(args.views) && args.views.length ? (args.views as ViewSpec[]) : ['iso'];
      const out = await session.render({
        file,
        views,
        contactSheet,
        width: typeof args.width === 'number' ? args.width : undefined,
        height: typeof args.height === 'number' ? args.height : undefined,
        format: args.format === 'jpeg' ? 'jpeg' : 'png',
        wireframe: Boolean(args.wireframe),
        rig: Boolean(args.rig),
        grid: Boolean(args.grid),
        background: typeof args.background === 'string' ? args.background : undefined,
        animation: (typeof args.animation === 'string' || typeof args.animation === 'number') ? args.animation : undefined,
        animationTime: typeof args.animation_time === 'number' ? args.animation_time : undefined,
        outputPath: typeof args.output_path === 'string' ? args.output_path : undefined,
        outputDir: typeof args.output_dir === 'string' ? args.output_dir : undefined,
        includeData: returnImages,
      });

      const summary = {
        file: out.file,
        format: out.format,
        ...(out.sheet
          ? { sheet: { path: out.sheet.path, width: out.sheet.width, height: out.sheet.height, bytes: out.sheet.bytes, mimeType: out.sheet.mimeType } }
          : {}),
        images: out.images.map(({ base64: _b, ...rest }) => rest),
        meta: out.meta,
      };
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: JSON.stringify(summary, null, 2) },
      ];
      if (returnImages) {
        if (out.sheet?.base64) {
          content.push({ type: 'image', data: out.sheet.base64, mimeType: out.sheet.mimeType });
        } else {
          for (const img of out.images) {
            if (img.base64) content.push({ type: 'image', data: img.base64, mimeType: img.mimeType });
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
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
      };
    }

    if (name === 'inspect_3d_model') {
      const file = asString(args.path, 'path');
      const out = await session.inspect(file);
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
